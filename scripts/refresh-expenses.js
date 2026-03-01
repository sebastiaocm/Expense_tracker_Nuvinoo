#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");
const { execFileSync, spawnSync } = require("child_process");

const ROOT_DIR = path.resolve(__dirname, "..");
const PRIMARY_INBOX_DIR = path.join(ROOT_DIR, "_Expense-inbox");
const LEGACY_INBOX_DIR = path.join(ROOT_DIR, "expense-inbox");
const DATA_DIR = path.join(ROOT_DIR, "data");
const LOGS_DIR = path.join(ROOT_DIR, "logs");
const EXPENSES_PATH = path.join(DATA_DIR, "expenses.json");
const SYNC_STATE_PATH = path.join(DATA_DIR, "sync-state.json");
const EXPENSES_JS_PATH = path.join(DATA_DIR, "expenses-data.js");
const SYNC_STATE_JS_PATH = path.join(DATA_DIR, "sync-state-data.js");
const CONFIG_PATH = path.join(DATA_DIR, "expense-config.json");
const HISTORY_LOG_PATH = path.join(LOGS_DIR, "refresh-history.log");
const DEFAULT_OLLAMA_BASE_URL = process.env.OLLAMA_BASE_URL || "http://127.0.0.1:11434";
const DEFAULT_OLLAMA_MODEL = process.env.OLLAMA_MODEL || "llama3.1";
const DEFAULT_OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS || 120000);
const ALLOWED_CURRENCIES = new Set(["USD", "CHF", "EUR"]);
const ALLOWED_TYPES = new Set(["recurring", "one-time"]);
const ALLOWED_PERIODS = new Set(["monthly", "yearly"]);
const ALLOWED_CATEGORIES = new Set([
    "AI/Software",
    "Cloud Storage",
    "Infrastructure/Dev/Backend",
    "Marketing/Sales",
    "Hardware",
    "Transport",
    "Other"
]);

const TEXT_EXTENSIONS = new Set([".eml", ".txt", ".md", ".html", ".htm", ".csv"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif"]);
const SUPPORTED_EXTENSIONS = new Set([...TEXT_EXTENSIONS, ...IMAGE_EXTENSIONS]);
const PARSER_VERSION = 4;

function ensureDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) {
        fs.mkdirSync(dirPath, { recursive: true });
    }
}

function readJson(filePath, fallbackValue) {
    try {
        if (!fs.existsSync(filePath)) {
            return fallbackValue;
        }
        const raw = fs.readFileSync(filePath, "utf8").trim();
        if (!raw) {
            return fallbackValue;
        }
        return JSON.parse(raw);
    } catch (error) {
        console.warn(`Could not parse ${filePath}, using fallback.`, error.message);
        return fallbackValue;
    }
}

function writeJson(filePath, value) {
    fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeJsData(filePath, globalName, value) {
    fs.writeFileSync(filePath, `window.${globalName} = ${JSON.stringify(value, null, 2)};\n`, "utf8");
}

function hasCommand(name) {
    const result = spawnSync("which", [name], { encoding: "utf8" });
    return result.status === 0;
}

function listInboxFilesRecursively(baseDir) {
    if (!fs.existsSync(baseDir)) {
        return [];
    }

    const output = [];

    function walk(currentPath) {
        const entries = fs.readdirSync(currentPath, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(currentPath, entry.name);
            if (entry.isDirectory()) {
                walk(fullPath);
                continue;
            }
            output.push(fullPath);
        }
    }

    walk(baseDir);
    return output;
}

function getFileCreatedMs(filePath) {
    const stat = fs.statSync(filePath);
    if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0) {
        return Math.floor(stat.birthtimeMs);
    }
    if (Number.isFinite(stat.ctimeMs) && stat.ctimeMs > 0) {
        return Math.floor(stat.ctimeMs);
    }
    return Math.floor(stat.mtimeMs);
}

function toRelativeWorkspacePath(filePath) {
    return path.relative(ROOT_DIR, filePath).split(path.sep).join("/");
}

function hashFile(filePath) {
    const digest = crypto.createHash("sha256");
    const content = fs.readFileSync(filePath);
    digest.update(content);
    return digest.digest("hex");
}

function normalizeWhitespace(text) {
    return String(text || "")
        .replace(/\r/g, "\n")
        .replace(/\n{2,}/g, "\n")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

function truncateForPrompt(text, maxChars = 16000) {
    const value = String(text || "");
    if (value.length <= maxChars) {
        return value;
    }
    return `${value.slice(0, maxChars)}\n\n[TRUNCATED]`;
}

function safeParseJsonObject(rawText) {
    const text = String(rawText || "").trim();
    if (!text) {
        return null;
    }

    try {
        return JSON.parse(text);
    } catch (_) {
        // Fall through to best-effort extraction from mixed text.
    }

    const firstBrace = text.indexOf("{");
    if (firstBrace === -1) {
        return null;
    }
    let depth = 0;
    for (let i = firstBrace; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
                const candidate = text.slice(firstBrace, i + 1);
                try {
                    return JSON.parse(candidate);
                } catch (_) {
                    return null;
                }
            }
        }
    }
    return null;
}

function normalizeIsoDate(input, fallbackDate) {
    const value = String(input || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return value;
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return fallbackDate;
    }
    return parsed.toISOString().slice(0, 10);
}

function normalizeModelExpense(raw, fallbackDate) {
    if (!raw || typeof raw !== "object") {
        return { error: "Model did not return a JSON object." };
    }

    const amount = Number(raw.amount);
    if (!Number.isFinite(amount) || amount === 0) {
        return { error: "Model returned an invalid amount." };
    }

    const currency = String(raw.currency || "").trim().toUpperCase();
    if (!ALLOWED_CURRENCIES.has(currency)) {
        return { error: "Model returned an unsupported currency." };
    }

    const type = String(raw.type || "").trim().toLowerCase();
    if (!ALLOWED_TYPES.has(type)) {
        return { error: "Model returned an invalid type." };
    }

    let period = null;
    if (type === "recurring") {
        period = String(raw.period || "monthly").trim().toLowerCase();
        if (!ALLOWED_PERIODS.has(period)) {
            period = "monthly";
        }
    }

    const category = String(raw.category || "Other").trim();
    const normalizedCategory = ALLOWED_CATEGORIES.has(category) ? category : "Other";
    const name = String(raw.name || "Imported Expense").trim() || "Imported Expense";
    const vendor = String(raw.vendor || "Unknown Vendor").trim() || "Unknown Vendor";
    const confidence = Number(raw.confidence);

    const expense = {
        name: name.slice(0, 120),
        vendor: vendor.slice(0, 120),
        amount: Number(amount.toFixed(2)),
        currency,
        type,
        category: normalizedCategory,
        date: normalizeIsoDate(raw.date, fallbackDate)
    };
    if (type === "recurring") {
        expense.period = period || "monthly";
    }
    if (Number.isFinite(confidence)) {
        expense.parseConfidence = Math.max(0, Math.min(1, confidence));
    }
    return { expense };
}

function buildExtractionPrompt(filePath, createdMs, text) {
    const fallbackDate = new Date(createdMs).toISOString().slice(0, 10);
    const relativePath = toRelativeWorkspacePath(filePath);
    const compactText = truncateForPrompt(text);
    return `
You are an expense extraction engine. Extract exactly ONE expense from the document below.
Return STRICT JSON only (no markdown, no explanation, no code fences).

Schema:
{
  "name": string,
  "vendor": string,
  "amount": number,
  "currency": "USD" | "CHF" | "EUR",
  "date": "YYYY-MM-DD",
  "type": "recurring" | "one-time",
  "period": "monthly" | "yearly" | null,
  "category": "AI/Software" | "Cloud Storage" | "Infrastructure/Dev/Backend" | "Marketing/Sales" | "Hardware" | "Transport" | "Other",
  "confidence": number
}

Rules:
- Use only information from the document text.
- If this is a refund or reversal, amount must be negative.
- Confidence must be between 0 and 1.
- If type is "one-time", set period to null.
- If type is "recurring" and period is unclear, set period to "monthly".
- Use fallback date "${fallbackDate}" only if no better date appears.
- Prefer merchant/entity names as vendor.

Document metadata:
- source_file: "${relativePath}"
- fallback_date: "${fallbackDate}"

Document content:
${compactText}
`.trim();
}

function postJson(url, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
        const target = new URL(url);
        const data = JSON.stringify(payload);
        const isHttps = target.protocol === "https:";
        const transport = isHttps ? https : http;
        const request = transport.request(
            {
                protocol: target.protocol,
                hostname: target.hostname,
                port: target.port || (isHttps ? 443 : 80),
                path: `${target.pathname}${target.search}`,
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(data)
                },
                timeout: timeoutMs
            },
            (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk) => {
                    body += chunk;
                });
                response.on("end", () => {
                    if (response.statusCode < 200 || response.statusCode >= 300) {
                        reject(new Error(`HTTP ${response.statusCode}: ${body.slice(0, 300)}`));
                        return;
                    }
                    resolve(body);
                });
            }
        );
        request.on("timeout", () => {
            request.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
        });
        request.on("error", (error) => reject(error));
        request.write(data);
        request.end();
    });
}

async function extractExpenseWithOllama(filePath, createdMs, text, runtimeConfig) {
    const prompt = buildExtractionPrompt(filePath, createdMs, text);
    const payload = {
        model: runtimeConfig.model,
        prompt,
        stream: false,
        options: {
            temperature: 0
        }
    };
    const rawResponse = await postJson(
        `${runtimeConfig.baseUrl.replace(/\/$/, "")}/api/generate`,
        payload,
        runtimeConfig.timeoutMs
    );
    const parsedResponse = JSON.parse(rawResponse);
    const generated = parsedResponse?.response;
    const modelObject = safeParseJsonObject(generated);
    return normalizeModelExpense(modelObject, new Date(createdMs).toISOString().slice(0, 10));
}

function stripLikelyEncodedEmailNoise(rawText) {
    const lines = String(rawText || "").replace(/\r\n/g, "\n").split("\n");
    const kept = [];
    let inBase64Part = false;

    for (const line of lines) {
        const trimmed = line.trim();

        if (/^--[^-\s]/.test(trimmed)) {
            inBase64Part = false;
            kept.push(line);
            continue;
        }

        if (/^Content-Transfer-Encoding:\s*base64\b/i.test(trimmed)) {
            inBase64Part = true;
            continue;
        }

        if (inBase64Part) {
            continue;
        }

        const looksLikeBase64Line =
            trimmed.length >= 60 &&
            !/\s/.test(trimmed) &&
            /^[A-Za-z0-9+/=]+$/.test(trimmed);
        if (looksLikeBase64Line) {
            continue;
        }

        kept.push(line);
    }

    return kept.join("\n");
}

function cleanNumberString(numberText) {
    const compact = numberText.replace(/[^\d,.-]/g, "");
    const lastDot = compact.lastIndexOf(".");
    const lastComma = compact.lastIndexOf(",");

    if (lastDot >= 0 && lastComma >= 0) {
        if (lastDot > lastComma) {
            return compact.replace(/,/g, "");
        }
        return compact.replace(/\./g, "").replace(",", ".");
    }
    if (lastComma >= 0 && lastDot === -1) {
        return compact.replace(",", ".");
    }
    return compact;
}

function parseAmountCandidates(text) {
    const candidates = [];
    const patterns = [
        /(?:\b|^)(USD|CHF|EUR)\s*([0-9][0-9.,]*)/gi,
        /(?:\b|^)(\$|€|CHF)\s*([0-9][0-9.,]*)/gi,
        /([0-9][0-9.,]*)\s*(USD|CHF|EUR)\b/gi
    ];

    for (const pattern of patterns) {
        let match;
        while ((match = pattern.exec(text)) !== null) {
            const tokenA = match[1];
            const tokenB = match[2];
            const rawCurrency = /[0-9]/.test(tokenA) ? tokenB : tokenA;
            const rawAmount = /[0-9]/.test(tokenA) ? tokenA : tokenB;

            const cleanedAmount = Number.parseFloat(cleanNumberString(rawAmount));
            if (!Number.isFinite(cleanedAmount) || cleanedAmount <= 0) {
                continue;
            }

            let currency = String(rawCurrency).toUpperCase();
            if (currency === "$") {
                currency = "USD";
            } else if (currency === "€") {
                currency = "EUR";
            }

            candidates.push({ currency, amount: Number(cleanedAmount.toFixed(2)) });
        }
    }

    return candidates;
}

function pickBestAmount(text, fallbackCurrency) {
    const candidates = parseAmountCandidates(text);
    if (!candidates.length) {
        return { amount: null, currency: fallbackCurrency };
    }

    const priorityLines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /\b(total|amount|charged|payment|invoice|receipt)\b/i.test(line));
    const priorityText = priorityLines.join("\n");
    const priorityCandidates = priorityText ? parseAmountCandidates(priorityText) : [];
    const source = priorityCandidates.length ? priorityCandidates : candidates;

    const ranked = new Map();
    for (const candidate of source) {
        const key = `${candidate.currency}|${candidate.amount.toFixed(2)}`;
        const current = ranked.get(key) || { ...candidate, count: 0 };
        current.count += 1;
        ranked.set(key, current);
    }

    return [...ranked.values()].sort((a, b) => {
        if (b.count !== a.count) {
            return b.count - a.count;
        }
        return b.amount - a.amount;
    })[0];
}

function toIsoDateFromParts(year, month, day) {
    const date = new Date(Date.UTC(year, month - 1, day));
    if (Number.isNaN(date.getTime())) {
        return null;
    }
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return null;
    }
    return `${year.toString().padStart(4, "0")}-${month.toString().padStart(2, "0")}-${day.toString().padStart(2, "0")}`;
}

function parseDateFromText(text, fallbackDate) {
    const patterns = [
        /\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b/g,
        /\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.](20\d{2})\b/g,
        /\b([A-Za-z]{3,9})\s+([0-3]?\d),?\s+(20\d{2})\b/g
    ];

    let match;

    while ((match = patterns[0].exec(text)) !== null) {
        const iso = toIsoDateFromParts(Number(match[1]), Number(match[2]), Number(match[3]));
        if (iso) {
            return iso;
        }
    }

    while ((match = patterns[1].exec(text)) !== null) {
        const iso = toIsoDateFromParts(Number(match[3]), Number(match[2]), Number(match[1]));
        if (iso) {
            return iso;
        }
    }

    const monthMap = {
        jan: 1, january: 1,
        feb: 2, february: 2,
        mar: 3, march: 3,
        apr: 4, april: 4,
        may: 5,
        jun: 6, june: 6,
        jul: 7, july: 7,
        aug: 8, august: 8,
        sep: 9, sept: 9, september: 9,
        oct: 10, october: 10,
        nov: 11, november: 11,
        dec: 12, december: 12
    };

    while ((match = patterns[2].exec(text)) !== null) {
        const month = monthMap[String(match[1]).toLowerCase()];
        if (!month) {
            continue;
        }
        const iso = toIsoDateFromParts(Number(match[3]), month, Number(match[2]));
        if (iso) {
            return iso;
        }
    }

    return fallbackDate;
}

function pickVendorAndCategory(textLower, config) {
    if (Array.isArray(config.vendorMappings)) {
        for (const mapping of config.vendorMappings) {
            if (!mapping || !mapping.match) {
                continue;
            }
            if (textLower.includes(String(mapping.match).toLowerCase())) {
                return {
                    vendor: mapping.vendor || "Unknown Vendor",
                    category: mapping.category || "Other",
                    name: mapping.name || null
                };
            }
        }
    }

    if (Array.isArray(config.keywordCategoryMappings)) {
        for (const mapping of config.keywordCategoryMappings) {
            if (!mapping || !mapping.match) {
                continue;
            }
            if (textLower.includes(String(mapping.match).toLowerCase())) {
                return {
                    vendor: "Unknown Vendor",
                    category: mapping.category || "Other",
                    name: null
                };
            }
        }
    }

    return { vendor: "Unknown Vendor", category: "Other", name: null };
}

function guessTypeAndPeriod(textLower, config) {
    const recurringHints = Array.isArray(config.recurringHints) ? config.recurringHints : [];
    const yearlyHints = Array.isArray(config.yearlyHints) ? config.yearlyHints : [];

    const isRecurring = recurringHints.some((hint) => textLower.includes(String(hint).toLowerCase()));
    if (!isRecurring) {
        return { type: "one-time", period: undefined };
    }
    const isYearly = yearlyHints.some((hint) => textLower.includes(String(hint).toLowerCase()));
    return { type: "recurring", period: isYearly ? "yearly" : "monthly" };
}

function isRefundLikeText(textLower, config) {
    const defaultHints = ["refund", "refunded", "reimbursement", "reimbursed", "chargeback", "returned", "money back"];
    const configuredHints = Array.isArray(config.refundHints)
        ? config.refundHints.map((hint) => String(hint || "").toLowerCase()).filter((hint) => hint.length > 0)
        : [];
    const hints = configuredHints.length > 0 ? configuredHints : defaultHints;
    return hints.some((hint) => {
        const token = String(hint || "").toLowerCase();
        return token.length > 0 && textLower.includes(token);
    });
}

function parseEmailSubject(rawText) {
    const match = rawText.match(/^subject:\s*(.+)$/im);
    if (!match) {
        return null;
    }
    return normalizeWhitespace(match[1]);
}

function expenseKey(expense) {
    return [
        String(expense.vendor || "").trim().toLowerCase(),
        Number(expense.amount || 0).toFixed(2),
        String(expense.currency || "").trim().toUpperCase(),
        String(expense.date || "").trim(),
        String(expense.type || "").trim().toLowerCase()
    ].join("|");
}

function extractTextFromFile(filePath, ocrAvailable) {
    const extension = path.extname(filePath).toLowerCase();
    if (TEXT_EXTENSIONS.has(extension)) {
        const rawText = fs.readFileSync(filePath, "utf8");
        if (extension === ".eml") {
            return normalizeWhitespace(stripLikelyEncodedEmailNoise(rawText));
        }
        return normalizeWhitespace(rawText);
    }

    if (IMAGE_EXTENSIONS.has(extension) && ocrAvailable) {
        try {
            const ocrText = execFileSync("tesseract", [filePath, "stdout"], {
                encoding: "utf8",
                maxBuffer: 10 * 1024 * 1024
            });
            return normalizeWhitespace(ocrText);
        } catch (error) {
            return "";
        }
    }

    return "";
}

async function extractExpenseFromContent(filePath, createdMs, text, runtimeConfig) {
    try {
        const parsed = await extractExpenseWithOllama(filePath, createdMs, text, runtimeConfig);
        if (!parsed.expense) {
            return parsed;
        }
        parsed.expense.sourceFile = toRelativeWorkspacePath(filePath);
        parsed.expense.sourceCreatedMs = createdMs;
        return parsed;
    } catch (error) {
        return { error: `Ollama extraction failed: ${error.message}` };
    }
}

function appendHistoryLog(summary, startTime, endTime) {
    ensureDirectory(LOGS_DIR);
    const line = [
        `[${new Date().toISOString()}]`,
        `durationMs=${endTime - startTime}`,
        `scanned=${summary.scanned}`,
        `added=${summary.added}`,
        `skipped=${summary.skipped}`,
        `failed=${summary.failed}`
    ].join(" ");
    fs.appendFileSync(HISTORY_LOG_PATH, `${line}\n`, "utf8");
}

function mergeProcessedFileRecords(existingRecords, newRecords) {
    const byHash = new Map();
    for (const record of existingRecords) {
        if (!record || !record.hash) {
            continue;
        }
        byHash.set(record.hash, record);
    }
    for (const record of newRecords) {
        if (!record || !record.hash) {
            continue;
        }
        byHash.set(record.hash, record);
    }
    const merged = [...byHash.values()].sort((a, b) => Number(b.createdMs || 0) - Number(a.createdMs || 0));
    return merged.slice(0, 5000);
}

function tokenSet(text) {
    const stopWords = new Set(["from", "your", "invoice", "receipt", "the", "and", "for", "with", "new", "plan"]);
    return new Set(
        String(text || "")
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .split(" ")
            .map((part) => part.trim())
            .filter((part) => part.length >= 4 && !stopWords.has(part))
    );
}

function dateDiffDays(a, b) {
    const left = new Date(a);
    const right = new Date(b);
    if (Number.isNaN(left.getTime()) || Number.isNaN(right.getTime())) {
        return 365;
    }
    return Math.abs(Math.round((left - right) / (1000 * 60 * 60 * 24)));
}

function backfillSourceLinks(expenses) {
    const sourceRows = expenses.filter((row) => row.sourceFile);
    if (!sourceRows.length) {
        return 0;
    }

    let linkedCount = 0;

    for (const row of expenses) {
        if (row.sourceFile) {
            continue;
        }

        const rowTokens = tokenSet(`${row.name || ""} ${row.vendor || ""}`);
        let best = null;
        let bestScore = -1;

        for (const candidate of sourceRows) {
            let score = 0;
            const sameVendor = candidate.vendor === row.vendor;
            const sameCategory = candidate.category === row.category;
            const sameType = candidate.type === row.type;
            const daysApart = dateDiffDays(candidate.date, row.date);
            const candidateTokens = tokenSet(`${candidate.name || ""} ${candidate.vendor || ""} ${candidate.sourceFile || ""}`);

            let overlap = 0;
            for (const token of rowTokens) {
                if (candidateTokens.has(token)) {
                    overlap += 1;
                }
            }

            if (sameVendor) {
                score += 100;
            }
            if (sameCategory) {
                score += 35;
            }
            if (sameType) {
                score += 25;
            }
            score += Math.max(0, 30 - daysApart);
            score += overlap * 40;

            if (score > bestScore) {
                bestScore = score;
                best = candidate;
            }
        }

        if (best && bestScore >= 60) {
            row.sourceFile = best.sourceFile;
            row.sourceCreatedMs = best.sourceCreatedMs;
            row.sourceHash = best.sourceHash;
            linkedCount += 1;
        }
    }

    return linkedCount;
}

function normalizeTextForMatch(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/=\?utf-8\?.*?\?=/gi, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function sourceFileStem(sourceFile) {
    const normalized = String(sourceFile || "").replace(/\\/g, "/");
    const filename = normalized.split("/").pop() || "";
    return filename.replace(/\.[^.]+$/, "");
}

function isLikelyEmailSubjectArtifact(expense) {
    const rawName = String(expense?.name || "").trim();
    if (!rawName) {
        return false;
    }
    if (/^=\?utf-8\?.*?\?=/i.test(rawName)) {
        return true;
    }

    const normalizedName = normalizeTextForMatch(rawName);
    const subjectLikePrefixes = [
        "your receipt",
        "new invoice",
        "payment successful",
        "thank you",
        "welcome to",
        "your refund"
    ];
    if (subjectLikePrefixes.some((prefix) => normalizedName.startsWith(prefix))) {
        return true;
    }

    if (expense?.sourceFile) {
        const normalizedStem = normalizeTextForMatch(sourceFileStem(expense.sourceFile));
        if (normalizedStem && normalizedName === normalizedStem) {
            return true;
        }
    }

    return false;
}

function normalizeRefundDirection(expenses, config) {
    let adjusted = 0;
    expenses.forEach((row) => {
        const textLower = [row?.name, row?.vendor, row?.sourceFile].filter(Boolean).join(" ").toLowerCase();
        if (!isRefundLikeText(textLower, config)) {
            return;
        }

        const amount = Number(row?.amount || 0);
        if (amount > 0) {
            row.amount = -Math.abs(amount);
            row.type = "one-time";
            delete row.period;
            adjusted += 1;
        }
    });
    return adjusted;
}

function pruneSourceHashDuplicates(expenses) {
    const byHash = new Map();
    expenses.forEach((expense, index) => {
        const sourceHash = expense?.sourceHash;
        if (!sourceHash) {
            return;
        }
        if (!byHash.has(sourceHash)) {
            byHash.set(sourceHash, []);
        }
        byHash.get(sourceHash).push({ expense, index });
    });

    const dropIndexes = new Set();
    byHash.forEach((group) => {
        if (group.length < 2) {
            return;
        }
        const seenSignatures = new Set();
        group.forEach(({ expense, index }) => {
            const signature = [
                String(expense?.vendor || "").trim().toLowerCase(),
                Number(expense?.amount || 0).toFixed(2),
                String(expense?.currency || "").trim().toUpperCase(),
                String(expense?.date || "").trim(),
                String(expense?.type || "").trim().toLowerCase()
            ].join("|");
            if (seenSignatures.has(signature)) {
                dropIndexes.add(index);
                return;
            }
            seenSignatures.add(signature);
        });

        const artifacts = group.filter(({ expense }) => isLikelyEmailSubjectArtifact(expense));
        const canonicalRows = group.filter(({ expense }) => !isLikelyEmailSubjectArtifact(expense));
        if (artifacts.length > 0 && canonicalRows.length > 0) {
            artifacts.forEach(({ index }) => dropIndexes.add(index));
        }
    });

    if (!dropIndexes.size) {
        return 0;
    }

    const filtered = expenses.filter((_, index) => !dropIndexes.has(index));
    expenses.length = 0;
    expenses.push(...filtered);
    return dropIndexes.size;
}

async function run() {
    const startedAt = Date.now();
    ensureDirectory(DATA_DIR);
    ensureDirectory(PRIMARY_INBOX_DIR);
    ensureDirectory(LOGS_DIR);

    const config = readJson(CONFIG_PATH, {});
    const runtimeConfig = {
        baseUrl: String(config.ollamaBaseUrl || DEFAULT_OLLAMA_BASE_URL),
        model: String(config.ollamaModel || DEFAULT_OLLAMA_MODEL),
        timeoutMs: Number(config.ollamaTimeoutMs || DEFAULT_OLLAMA_TIMEOUT_MS)
    };
    if (!Number.isFinite(runtimeConfig.timeoutMs) || runtimeConfig.timeoutMs <= 0) {
        runtimeConfig.timeoutMs = DEFAULT_OLLAMA_TIMEOUT_MS;
    }
    const expenses = readJson(EXPENSES_PATH, []);
    const syncState = readJson(SYNC_STATE_PATH, {
        lastSuccessfulRunAt: null,
        parserVersion: 1,
        lastProcessedCreatedMs: 0,
        processedFiles: [],
        lastRunSummary: { added: 0, updated: 0, skipped: 0, failed: 0 }
    });
    const parserVersionChanged = Number(syncState.parserVersion || 0) !== PARSER_VERSION;

    const ocrAvailable = hasCommand("tesseract");
    const existingKeys = new Set(expenses.map(expenseKey));
    const previousByHash = new Map(
        (Array.isArray(syncState.processedFiles) ? syncState.processedFiles : [])
            .filter((entry) => entry && entry.hash)
            .map((entry) => [entry.hash, entry])
    );

    const inboxDirs = [PRIMARY_INBOX_DIR];
    if (fs.existsSync(LEGACY_INBOX_DIR)) {
        inboxDirs.push(LEGACY_INBOX_DIR);
    }

    const files = inboxDirs
        .flatMap((inboxDir) => listInboxFilesRecursively(inboxDir))
        .filter((filePath) => SUPPORTED_EXTENSIONS.has(path.extname(filePath).toLowerCase()))
        .map((filePath) => ({
            path: filePath,
            createdMs: getFileCreatedMs(filePath),
            hash: hashFile(filePath)
        }))
        .sort((a, b) => a.createdMs - b.createdMs);

    const summary = {
        scanned: files.length,
        added: 0,
        updated: 0,
        skipped: 0,
        failed: 0,
        removedStale: 0
    };
    const newProcessedRecords = [];
    let lastProcessedCreatedMs = Number(syncState.lastProcessedCreatedMs || 0);

    for (const fileInfo of files) {
        const oldRecord = previousByHash.get(fileInfo.hash);
        const shouldRetry = oldRecord && oldRecord.status === "failed";
        const isNewByDate = fileInfo.createdMs > lastProcessedCreatedMs;
        const neverSeenBefore = !oldRecord;
        const shouldProcess = isNewByDate || neverSeenBefore || shouldRetry || parserVersionChanged;

        if (!shouldProcess) {
            summary.skipped += 1;
            continue;
        }

        const relativePath = toRelativeWorkspacePath(fileInfo.path);
        const text = extractTextFromFile(fileInfo.path, ocrAvailable);
        if (!text) {
            summary.failed += 1;
            newProcessedRecords.push({
                path: relativePath,
                hash: fileInfo.hash,
                createdMs: fileInfo.createdMs,
                status: "failed",
                error: "No readable text extracted.",
                processedAt: new Date().toISOString()
            });
            continue;
        }

        const parsed = await extractExpenseFromContent(fileInfo.path, fileInfo.createdMs, text, runtimeConfig);
        if (!parsed.expense) {
            const staleRows = expenses.filter(
                (row) => row.sourceHash === fileInfo.hash && isLikelyEmailSubjectArtifact(row)
            );
            if (staleRows.length) {
                const staleIds = new Set(staleRows.map((row) => row));
                const beforeCount = expenses.length;
                const kept = expenses.filter((row) => !staleIds.has(row));
                summary.removedStale += beforeCount - kept.length;
                expenses.length = 0;
                expenses.push(...kept);
                existingKeys.clear();
                expenses.forEach((expense) => existingKeys.add(expenseKey(expense)));
            }

            summary.failed += 1;
            newProcessedRecords.push({
                path: relativePath,
                hash: fileInfo.hash,
                createdMs: fileInfo.createdMs,
                status: "failed",
                error: parsed.error || "Could not classify expense.",
                processedAt: new Date().toISOString()
            });
            continue;
        }

        parsed.expense.sourceHash = fileInfo.hash;
        const existingBySourceIndex = expenses.findIndex((existing) => existing.sourceHash === fileInfo.hash);
        if (existingBySourceIndex >= 0) {
            const existingExpense = expenses[existingBySourceIndex];
            const existingExpenseKey = expenseKey(existingExpense);
            const updatedExpense = {
                ...existingExpense,
                ...parsed.expense,
                sourceHash: fileInfo.hash
            };
            const updatedExpenseKey = expenseKey(updatedExpense);
            const changed = JSON.stringify(existingExpense) !== JSON.stringify(updatedExpense);

            expenses[existingBySourceIndex] = updatedExpense;
            existingKeys.delete(existingExpenseKey);
            existingKeys.add(updatedExpenseKey);

            if (changed) {
                summary.updated += 1;
            } else {
                summary.skipped += 1;
            }
            newProcessedRecords.push({
                path: relativePath,
                hash: fileInfo.hash,
                createdMs: fileInfo.createdMs,
                status: changed ? "updated" : "duplicate",
                processedAt: new Date().toISOString()
            });
            continue;
        }

        const key = expenseKey(parsed.expense);
        if (existingKeys.has(key)) {
            const existingDuplicate = expenses.find((existing) => expenseKey(existing) === key);
            if (existingDuplicate && !existingDuplicate.sourceFile) {
                existingDuplicate.sourceFile = parsed.expense.sourceFile;
                existingDuplicate.sourceCreatedMs = parsed.expense.sourceCreatedMs;
                existingDuplicate.sourceHash = parsed.expense.sourceHash;
            }
            summary.skipped += 1;
            newProcessedRecords.push({
                path: relativePath,
                hash: fileInfo.hash,
                createdMs: fileInfo.createdMs,
                status: "duplicate",
                processedAt: new Date().toISOString()
            });
            continue;
        }

        expenses.push(parsed.expense);
        existingKeys.add(key);
        summary.added += 1;
        newProcessedRecords.push({
            path: relativePath,
            hash: fileInfo.hash,
            createdMs: fileInfo.createdMs,
            status: "added",
            processedAt: new Date().toISOString()
        });
    }

    if (files.length > 0) {
        const maxCreatedMs = Math.max(...files.map((fileInfo) => fileInfo.createdMs));
        lastProcessedCreatedMs = Math.max(lastProcessedCreatedMs, maxCreatedMs);
    }

    const linkedExisting = backfillSourceLinks(expenses);
    const droppedDuplicates = pruneSourceHashDuplicates(expenses);

    expenses.sort((a, b) => new Date(b.date) - new Date(a.date));
    writeJson(EXPENSES_PATH, expenses);

    const updatedSyncState = {
        lastSuccessfulRunAt: new Date().toISOString(),
        parserVersion: PARSER_VERSION,
        lastProcessedCreatedMs,
        processedFiles: mergeProcessedFileRecords(syncState.processedFiles || [], newProcessedRecords),
        lastRunSummary: {
            added: summary.added,
            updated: summary.updated,
            skipped: summary.skipped,
            failed: summary.failed,
            removedStale: summary.removedStale,
            droppedDuplicates
        }
    };
    writeJson(SYNC_STATE_PATH, updatedSyncState);
    writeJsData(EXPENSES_JS_PATH, "__EXPENSES_DATA__", expenses);
    writeJsData(SYNC_STATE_JS_PATH, "__SYNC_STATE_DATA__", updatedSyncState);

    const endedAt = Date.now();
    appendHistoryLog(summary, startedAt, endedAt);

    console.log("Expense refresh complete.");
    console.log(`Scanned: ${summary.scanned}`);
    console.log(`Added: ${summary.added}`);
    console.log(`Updated: ${summary.updated}`);
    console.log(`Skipped: ${summary.skipped}`);
    console.log(`Failed: ${summary.failed}`);
    console.log(`Removed stale rows: ${summary.removedStale}`);
    console.log(`Linked existing rows: ${linkedExisting}`);
    console.log(`Dropped duplicate artifacts: ${droppedDuplicates}`);
    if (!ocrAvailable) {
        console.log("OCR note: tesseract not found, image files may fail without readable text.");
    }
    console.log(`LLM parser: ${runtimeConfig.model} @ ${runtimeConfig.baseUrl}`);
}

run().catch((error) => {
    console.error("Expense refresh failed.", error);
    process.exitCode = 1;
});
