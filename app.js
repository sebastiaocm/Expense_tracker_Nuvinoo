let expenses = [];

const EXPENSES_DATA_PATH = "./data/expenses.json";
const SYNC_STATE_PATH = "./data/sync-state.json";
const EXPENSES_SCRIPT_DATA_PATH = "./data/expenses-data.js";
const SYNC_STATE_SCRIPT_DATA_PATH = "./data/sync-state-data.js";

// Edit this object whenever you want to adjust conversion rates.
const CURRENCY_CONFIG = {
    baseCurrency: "CHF",
    ratesToBase: {
        CHF: 1,
        USD: 0.88,
        EUR: 0.95
    },
    defaultDisplayCurrency: "USD"
};

const COMBINED_CATEGORY = "Infrastructure/Dev/Backend";
const groupedCategories = new Set(["Infrastructure", "Development Tools", "Backend/Database"]);
const DISPLAY_MODE = {
    USD: "usd",
    ORIGINAL: "original"
};
let currentDisplayMode = DISPLAY_MODE.USD;
let currentTypeFilter = "all";
let currentTimelineMonths = null;
let timelineBounds = null;
let droppedArtifactCount = 0;

function debugLog(runId, hypothesisId, location, message, data = {}) {
    fetch("http://127.0.0.1:7721/ingest/71eff59d-e7e2-4bf2-88c9-04138c37b119", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Debug-Session-Id": "b9b8b1"
        },
        body: JSON.stringify({
            sessionId: "b9b8b1",
            runId,
            hypothesisId,
            location,
            message,
            data,
            timestamp: Date.now()
        })
    }).catch(() => {});
}

function convertAmount(amount, fromCurrency, toCurrency) {
    const fromRate = CURRENCY_CONFIG.ratesToBase[fromCurrency];
    const toRate = CURRENCY_CONFIG.ratesToBase[toCurrency];
    if (!fromRate || !toRate) {
        return amount;
    }
    const amountBase = amount * fromRate;
    return amountBase / toRate;
}

function convertToUSD(amount, currency) {
    return convertAmount(amount, currency, CURRENCY_CONFIG.defaultDisplayCurrency);
}

function formatNumber(amount) {
    return new Intl.NumberFormat("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2
    }).format(amount);
}

function formatCurrencyByCode(amount, currencyCode, showCurrency = true) {
    const numericAmount = Number(amount) || 0;
    const absFormatted = formatNumber(Math.abs(numericAmount));
    const sign = numericAmount < 0 ? "-" : "";
    if (!showCurrency) {
        return `${sign}${absFormatted}`;
    }
    if (currencyCode === "USD") {
        return `${sign}$${absFormatted}`;
    }
    return `${sign}${currencyCode} ${absFormatted}`;
}

function formatPrimaryCurrency(amount, showCurrency = true) {
    return formatCurrencyByCode(amount, CURRENCY_CONFIG.defaultDisplayCurrency, showCurrency);
}

function normalizeCategory(category) {
    return groupedCategories.has(category) ? COMBINED_CATEGORY : category;
}

function normalizeTextForMatch(value) {
    return String(value || "")
        .toLowerCase()
        .replace(/=\?utf-8\?.*?\?=/gi, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
}

function extractSourceStem(sourceFile) {
    const normalized = String(sourceFile || "").replace(/\\/g, "/");
    const filename = normalized.split("/").pop() || "";
    return filename.replace(/\.[^.]+$/, "");
}

function isLikelyRefundLike(expense) {
    const haystack = [
        expense?.name,
        expense?.vendor,
        expense?.sourceFile
    ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

    return /\b(refund|refunded|reimburse|reimbursed|reimbursement|chargeback|returned|return issued|money back)\b/i.test(haystack);
}

function getEffectiveAmount(expense) {
    const raw = Number(expense?.amount) || 0;
    if (raw > 0 && isLikelyRefundLike(expense)) {
        return -raw;
    }
    return raw;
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
        const normalizedStem = normalizeTextForMatch(extractSourceStem(expense.sourceFile));
        if (normalizedStem && normalizedName === normalizedStem) {
            return true;
        }
    }

    return false;
}

function sanitizeLoadedExpenses(rows) {
    const normalizedRows = Array.isArray(rows) ? rows : [];
    const bySourceHash = new Map();

    normalizedRows.forEach((expense, index) => {
        const sourceHash = expense?.sourceHash;
        if (!sourceHash) {
            return;
        }
        if (!bySourceHash.has(sourceHash)) {
            bySourceHash.set(sourceHash, []);
        }
        bySourceHash.get(sourceHash).push({ expense, index });
    });

    const dropIndexes = new Set();
    bySourceHash.forEach((group) => {
        if (group.length < 2) {
            return;
        }

        const artifacts = group.filter(({ expense }) => isLikelyEmailSubjectArtifact(expense));
        const canonicalRows = group.filter(({ expense }) => !isLikelyEmailSubjectArtifact(expense));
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

        if (artifacts.length > 0 && canonicalRows.length > 0) {
            artifacts.forEach(({ index }) => dropIndexes.add(index));
        }
    });

    return {
        expenses: normalizedRows.filter((_, index) => !dropIndexes.has(index)),
        droppedCount: dropIndexes.size
    };
}

function escapeHtml(text) {
    return String(text)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

function formatDateTime(value) {
    if (!value) {
        return "Never";
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
        return "Never";
    }
    return parsed.toLocaleString();
}

function parseExpenseDate(value) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function normalizeRecurrenceKeyPart(value) {
    const normalized = String(value || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
        .replace(/\s+/g, "-");
    return normalized || "unknown";
}

function getExpenseRecurrenceKey(expense) {
    const explicit = String(expense?.recurrenceKey || "").trim().toLowerCase();
    if (explicit) {
        return explicit;
    }
    return `${normalizeRecurrenceKeyPart(expense?.vendor)}::${normalizeRecurrenceKeyPart(expense?.name)}`;
}

function getRecurringMonthlyAmount(expense) {
    const effectiveAmount = getEffectiveAmount(expense);
    return expense?.period === "yearly" ? effectiveAmount / 12 : effectiveAmount;
}

function getLatestRecurringByKey(rows) {
    const latestByKey = new Map();
    (Array.isArray(rows) ? rows : [])
        .filter((exp) => exp?.type === "recurring")
        .forEach((exp) => {
            const key = getExpenseRecurrenceKey(exp);
            const existing = latestByKey.get(key);
            const currentDate = parseExpenseDate(exp?.date);
            const existingDate = parseExpenseDate(existing?.date);
            if (!existing || (currentDate && (!existingDate || currentDate > existingDate))) {
                latestByKey.set(key, exp);
            }
        });
    return Array.from(latestByKey.values());
}

function getMonthSpanInclusive(minDate, maxDate) {
    if (!minDate || !maxDate) {
        return 1;
    }
    const yearDiff = maxDate.getFullYear() - minDate.getFullYear();
    const monthDiff = maxDate.getMonth() - minDate.getMonth();
    return Math.max(1, yearDiff * 12 + monthDiff + 1);
}

function computeTimelineBounds(rows) {
    const datedRows = (Array.isArray(rows) ? rows : [])
        .map((row) => ({ row, parsedDate: parseExpenseDate(row?.date) }))
        .filter((entry) => entry.parsedDate);

    if (!datedRows.length) {
        return null;
    }

    let minDate = datedRows[0].parsedDate;
    let maxDate = datedRows[0].parsedDate;
    datedRows.forEach(({ parsedDate }) => {
        if (parsedDate < minDate) {
            minDate = parsedDate;
        }
        if (parsedDate > maxDate) {
            maxDate = parsedDate;
        }
    });

    return {
        minDate,
        maxDate,
        maxMonths: getMonthSpanInclusive(minDate, maxDate)
    };
}

function getTimelineStartDate(maxDate, monthsBack) {
    const months = Math.max(1, Number(monthsBack) || 1);
    return new Date(maxDate.getFullYear(), maxDate.getMonth() - (months - 1), 1);
}

function formatDateLabel(dateValue) {
    return dateValue.toLocaleDateString(undefined, { year: "numeric", month: "short" });
}

function setupTimelineForCurrentData() {
    const slider = document.getElementById("timelineSlider");
    if (!slider) {
        return;
    }

    timelineBounds = computeTimelineBounds(expenses);
    if (!timelineBounds) {
        currentTimelineMonths = null;
        slider.min = "1";
        slider.max = "1";
        slider.value = "1";
        slider.disabled = true;
        updateTimelineUI();
        return;
    }

    slider.min = "1";
    slider.max = String(timelineBounds.maxMonths);
    currentTimelineMonths = timelineBounds.maxMonths;
    slider.value = String(currentTimelineMonths);
    slider.disabled = timelineBounds.maxMonths === 1;
    updateTimelineUI();
}

function updateTimelineUI() {
    const slider = document.getElementById("timelineSlider");
    const monthsLabel = document.getElementById("timelineMonthsLabel");
    const rangeLabel = document.getElementById("timelineRangeLabel");
    if (!slider || !monthsLabel || !rangeLabel) {
        return;
    }

    if (!timelineBounds) {
        monthsLabel.textContent = "All available months";
        rangeLabel.textContent = "No expense dates available yet.";
        return;
    }

    const activeMonths = Math.max(1, Number(currentTimelineMonths) || timelineBounds.maxMonths);
    const clampedMonths = Math.min(activeMonths, timelineBounds.maxMonths);
    const startDate = getTimelineStartDate(timelineBounds.maxDate, clampedMonths);
    const usesAllData = clampedMonths === timelineBounds.maxMonths;

    monthsLabel.textContent = usesAllData
        ? "All available months"
        : `Last ${clampedMonths} month${clampedMonths === 1 ? "" : "s"}`;
    rangeLabel.textContent = `${formatDateLabel(startDate)} to ${formatDateLabel(timelineBounds.maxDate)}`;
}

function updateSyncStatus(message, tone = "info") {
    const statusEl = document.getElementById("syncStatus");
    if (!statusEl) {
        return;
    }
    statusEl.textContent = message;
    statusEl.dataset.tone = tone;
}

async function loadJson(path) {
    // #region agent log
    debugLog("ui-pre-fix", "H1", "app.js:loadJson", "Attempting JSON load", { path });
    // #endregion
    const response = await fetch(`${path}?t=${Date.now()}`, { cache: "no-store" });
    if (!response.ok) {
        throw new Error(`Failed to load ${path} (${response.status})`);
    }
    return response.json();
}

function loadScript(path, scriptId) {
    return new Promise((resolve, reject) => {
        const previous = document.getElementById(scriptId);
        if (previous) {
            previous.remove();
        }

        const script = document.createElement("script");
        script.id = scriptId;
        script.src = `${path}?t=${Date.now()}`;
        script.async = false;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load script: ${path}`));
        document.head.appendChild(script);
    });
}

async function loadFromScriptDataFiles() {
    window.__EXPENSES_DATA__ = undefined;
    window.__SYNC_STATE_DATA__ = undefined;

    await loadScript(EXPENSES_SCRIPT_DATA_PATH, "expensesDataScript");
    await loadScript(SYNC_STATE_SCRIPT_DATA_PATH, "syncStateDataScript");

    return {
        loadedExpenses: window.__EXPENSES_DATA__,
        syncState: window.__SYNC_STATE_DATA__
    };
}

async function refreshDataFromFiles(showSuccessMessage = true) {
    try {
        let loadedExpenses;
        let syncState;
        let dataSource = "json";

        try {
            [loadedExpenses, syncState] = await Promise.all([
                loadJson(EXPENSES_DATA_PATH),
                loadJson(SYNC_STATE_PATH)
            ]);
        } catch (fetchError) {
            // #region agent log
            debugLog("ui-pre-fix", "H1", "app.js:refreshDataFromFiles", "JSON fetch failed, falling back to script data", {
                error: String(fetchError && fetchError.message ? fetchError.message : fetchError)
            });
            // #endregion
            const scriptLoaded = await loadFromScriptDataFiles();
            loadedExpenses = scriptLoaded.loadedExpenses;
            syncState = scriptLoaded.syncState;
            dataSource = "script";
        }

        const sanitized = sanitizeLoadedExpenses(loadedExpenses);
        expenses = sanitized.expenses;
        droppedArtifactCount = sanitized.droppedCount;
        setupTimelineForCurrentData();
        // #region agent log
        debugLog("ui-pre-fix", "H5", "app.js:refreshDataFromFiles", "Loaded expenses and sync state", {
            dataSource,
            loadedCount: Array.isArray(loadedExpenses) ? loadedExpenses.length : null,
            sanitizedCount: expenses.length,
            droppedArtifactCount,
            summary: syncState?.lastRunSummary || null
        });
        // #endregion
        refreshUI();

        const count = expenses.length;
        const summary = syncState?.lastRunSummary || {};
        const added = Number(summary.added || 0);
        const updated = Number(summary.updated || 0);
        const skipped = Number(summary.skipped || 0);
        const failed = Number(summary.failed || 0);
        const lastRun = formatDateTime(syncState?.lastSuccessfulRunAt);

        if (showSuccessMessage) {
            const cleanupNote = droppedArtifactCount > 0
                ? ` Hidden ${droppedArtifactCount} low-confidence imported duplicates.`
                : "";
            updateSyncStatus(
                `Loaded ${count} expenses. Last sync: ${lastRun}. Added ${added}, updated ${updated}, skipped ${skipped}, failed ${failed}.${cleanupNote}`,
                "success"
            );
        } else {
            const cleanupNote = droppedArtifactCount > 0
                ? ` Hidden ${droppedArtifactCount} low-confidence imported duplicates.`
                : "";
            updateSyncStatus(
                `Ready. ${count} expenses loaded. Last sync: ${lastRun}.${cleanupNote}`,
                "info"
            );
        }
    } catch (error) {
        refreshUI();
        updateSyncStatus(
            "Could not load data files. Run refresh script in Cursor and reopen this tracker.",
            "error"
        );
        console.error(error);
    }
}

function calculateTotals() {
    const activeExpenses = getTimeFilteredExpenses();
    const recurringServices = getLatestRecurringByKey(activeExpenses);
    let totalRecurringMonthly = 0;
    let totalPeriodSpend = 0;
    let totalOneTime = 0;

    activeExpenses.forEach((exp) => {
        const amountUSD = convertToUSD(getEffectiveAmount(exp), exp.currency);
        totalPeriodSpend += amountUSD;
        if (exp.type === "one-time") {
            totalOneTime += amountUSD;
        }
    });

    recurringServices.forEach((exp) => {
        const monthlyAmountUSD = convertToUSD(getRecurringMonthlyAmount(exp), exp.currency);
        totalRecurringMonthly += monthlyAmountUSD;
    });

    return {
        totalRecurringMonthly,
        totalPeriodSpend,
        totalOneTime,
        recurringServiceCount: recurringServices.length,
        oneTimeCount: activeExpenses.filter((exp) => exp.type === "one-time").length
    };
}

function calculateTotalsByCurrency() {
    const activeExpenses = getTimeFilteredExpenses();
    const recurringServices = getLatestRecurringByKey(activeExpenses);
    const totals = {
        recurring: {},
        oneTime: {},
        periodSpend: {}
    };

    activeExpenses.forEach((exp) => {
        const effectiveAmount = getEffectiveAmount(exp);
        totals.periodSpend[exp.currency] = (totals.periodSpend[exp.currency] || 0) + effectiveAmount;
        if (exp.type === "one-time") {
            totals.oneTime[exp.currency] = (totals.oneTime[exp.currency] || 0) + effectiveAmount;
        }
    });

    recurringServices.forEach((exp) => {
        const monthlyAmount = getRecurringMonthlyAmount(exp);
        totals.recurring[exp.currency] = (totals.recurring[exp.currency] || 0) + monthlyAmount;
    });

    return totals;
}

function formatMixedCurrencySummary(bucket) {
    const entries = Object.entries(bucket).sort((a, b) => a[0].localeCompare(b[0]));
    if (!entries.length) {
        return "$0.00";
    }
    return entries
        .map(([currency, amount]) => formatCurrencyByCode(amount, currency))
        .join(" | ");
}

function getFilteredExpenses() {
    const timelineFiltered = getTimeFilteredExpenses();
    if (currentTypeFilter === "recurring") {
        return timelineFiltered.filter((exp) => exp.type === "recurring");
    }
    if (currentTypeFilter === "one-time") {
        return timelineFiltered.filter((exp) => exp.type === "one-time");
    }
    return timelineFiltered;
}

function getTimeFilteredExpenses() {
    if (!timelineBounds || !expenses.length) {
        return expenses;
    }
    const months = Math.max(1, Number(currentTimelineMonths) || timelineBounds.maxMonths);
    const clampedMonths = Math.min(months, timelineBounds.maxMonths);
    const startDate = getTimelineStartDate(timelineBounds.maxDate, clampedMonths);
    return expenses.filter((expense) => {
        const parsedDate = parseExpenseDate(expense?.date);
        return parsedDate && parsedDate >= startDate && parsedDate <= timelineBounds.maxDate;
    });
}

function getCategoryTotals(filteredExpenses = expenses) {
    const categories = {};
    filteredExpenses.forEach((exp) => {
        const amountUSD = convertToUSD(getEffectiveAmount(exp), exp.currency);
        const category = normalizeCategory(exp.category);
        if (!categories[category]) {
            categories[category] = 0;
        }
        categories[category] += amountUSD;
    });
    return Object.entries(categories)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6);
}

function renderDashboard() {
    const { totalRecurringMonthly, totalPeriodSpend, totalOneTime, recurringServiceCount, oneTimeCount } = calculateTotals();
    const totalsByCurrency = calculateTotalsByCurrency();

    const totalExpensesEl = document.getElementById("totalExpenses");
    const recurringTotalEl = document.getElementById("recurringTotal");
    const oneTimeTotalEl = document.getElementById("oneTimeTotal");

    if (currentDisplayMode === DISPLAY_MODE.USD) {
        totalExpensesEl.textContent = formatPrimaryCurrency(totalPeriodSpend);
        recurringTotalEl.textContent = formatPrimaryCurrency(totalRecurringMonthly);
        oneTimeTotalEl.textContent = formatPrimaryCurrency(totalOneTime);
    } else {
        totalExpensesEl.textContent = formatMixedCurrencySummary(totalsByCurrency.periodSpend);
        recurringTotalEl.textContent = formatMixedCurrencySummary(totalsByCurrency.recurring);
        oneTimeTotalEl.textContent = formatMixedCurrencySummary(totalsByCurrency.oneTime);
    }

    document.getElementById("recurringCount").textContent = `${recurringServiceCount} recurring services`;
    document.getElementById("oneTimeCount").textContent = `${oneTimeCount} one-time invoices`;
}

function renderCategoryChart() {
    const filteredExpenses = getFilteredExpenses();
    const categoryTotals = getCategoryTotals(filteredExpenses);
    const chartTitle = document.getElementById("chartTitle");
    const titleByFilter = {
        all: "Expenses by Category",
        recurring: "Recurring Expenses by Category",
        "one-time": "One-Time Expenses by Category"
    };
    if (chartTitle) {
        const baseTitle = titleByFilter[currentTypeFilter] || titleByFilter.all;
        chartTitle.textContent =
            currentDisplayMode === DISPLAY_MODE.USD
                ? baseTitle
                : `${baseTitle} (USD equivalent)`;
    }
    if (!categoryTotals.length) {
        document.getElementById("categoryChart").innerHTML = "<div>No expenses for this filter yet.</div>";
        return;
    }
    const maxAmount = Math.max(...categoryTotals.map((c) => c[1]));
    const chartHTML = categoryTotals
        .map(([category, amount]) => {
            const percentage = (amount / maxAmount) * 100;
            return `
                <div class="bar-item">
                    <div class="bar-label">${escapeHtml(category)}</div>
                    <div class="bar-container">
                        <div class="bar-fill" style="width: ${percentage}%">
                            <span class="bar-value">${formatPrimaryCurrency(amount)}</span>
                        </div>
                    </div>
                </div>
            `;
        })
        .join("");
    document.getElementById("categoryChart").innerHTML = chartHTML;
}

function resolveSourceFile(expense) {
    if (expense.sourceFile) {
        return expense.sourceFile;
    }

    const sourceCandidates = expenses.filter((candidate) => candidate.sourceFile);
    if (!sourceCandidates.length) {
        return null;
    }

    // 1) Exact structural match
    const exact = sourceCandidates.find((candidate) =>
        candidate.name === expense.name &&
        candidate.vendor === expense.vendor &&
        Number(candidate.amount) === Number(expense.amount) &&
        candidate.currency === expense.currency &&
        candidate.type === expense.type
    );
    if (exact) {
        return exact.sourceFile;
    }

    // 2) Best-effort match for legacy rows (metadata + source filename tokens)
    function dateDiffDays(a, b) {
        const left = new Date(a);
        const right = new Date(b);
        if (Number.isNaN(left.getTime()) || Number.isNaN(right.getTime())) {
            return 365;
        }
        return Math.abs(Math.round((left - right) / (1000 * 60 * 60 * 24)));
    }

    function tokenSet(text) {
        const stopWords = new Set(["from", "your", "invoice", "receipt", "the", "and", "for", "with", "new"]);
        return new Set(
            String(text || "")
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, " ")
                .split(" ")
                .map((part) => part.trim())
                .filter((part) => part.length >= 4 && !stopWords.has(part))
        );
    }

    const expenseTokens = tokenSet(`${expense.name} ${expense.vendor}`);

    let best = null;
    let bestScore = -1;

    for (const candidate of sourceCandidates) {
        let score = 0;
        const sameVendor = candidate.vendor === expense.vendor;
        const sameType = candidate.type === expense.type;
        const sameCategory = candidate.category === expense.category;
        const daysApart = dateDiffDays(candidate.date, expense.date);
        const sourceText = String(candidate.sourceFile || "").toLowerCase();
        const candidateTokens = tokenSet(`${candidate.name} ${candidate.vendor} ${candidate.sourceFile}`);
        let overlappingTokens = 0;
        for (const token of expenseTokens) {
            if (candidateTokens.has(token) || sourceText.includes(token)) {
                overlappingTokens += 1;
            }
        }

        if (sameVendor) {
            score += 100;
        }
        if (sameType) {
            score += 30;
        }
        if (sameCategory) {
            score += 20;
        }
        score += Math.max(0, 30 - daysApart);
        score += overlappingTokens * 35;

        if (score > bestScore) {
            bestScore = score;
            best = candidate;
        }
    }

    // Require a reasonably reliable match before opening arbitrary files.
    if (best && bestScore >= 60) {
        // #region agent log
        debugLog("ui-pre-fix", "H4", "app.js:resolveSourceFile", "Resolved source file via heuristic", {
            expenseName: expense?.name || null,
            expenseVendor: expense?.vendor || null,
            score: bestScore,
            resolvedSourceFile: best.sourceFile || null
        });
        // #endregion
        return best.sourceFile;
    }
    return null;
}

function renderExpenseItem(expense) {
    const effectiveAmount = getEffectiveAmount(expense);
    const amountUSD = convertToUSD(effectiveAmount, expense.currency);
    const displayAmount =
        currentDisplayMode === DISPLAY_MODE.USD
            ? formatPrimaryCurrency(amountUSD)
            : formatCurrencyByCode(effectiveAmount, expense.currency);
    const normalizedCategory = normalizeCategory(expense.category);
    const sourceFile = resolveSourceFile(expense);
    const hasSource = Boolean(sourceFile);
    const sourceAttr = hasSource ? ` data-source-file="${escapeHtml(sourceFile)}"` : "";
    const titleAttr = hasSource ? ' title="Double-click to open source file"' : "";

    const periodText = expense.period ? ` • ${expense.period}` : "";
    const badgeClass = expense.type === "recurring" ? "recurring" : "one-time";
    const badgeText = expense.type === "recurring" ? "Recurring" : "One-Time";

    return `
        <div class="expense-item${hasSource ? " has-source" : ""}" data-type="${expense.type}"${sourceAttr}${titleAttr}>
            <div class="expense-info">
                <div class="expense-name">
                    ${escapeHtml(expense.name)}
                    <span class="badge ${badgeClass}">${badgeText}</span>
                    <span class="category-tag">${escapeHtml(normalizedCategory)}</span>
                </div>
                <div class="expense-details">
                    ${escapeHtml(expense.vendor)} • ${escapeHtml(expense.date)}${escapeHtml(periodText)}
                </div>
            </div>
            <div class="expense-amount">${displayAmount}</div>
        </div>
    `;
}

function sortByDateDesc(list) {
    return [...list].sort((a, b) => new Date(b.date) - new Date(a.date));
}

function renderExpenses() {
    const timelineExpenses = getTimeFilteredExpenses();
    const recurringExpenses = sortByDateDesc(timelineExpenses.filter((e) => e.type === "recurring"));
    const oneTimeExpenses = sortByDateDesc(timelineExpenses.filter((e) => e.type === "one-time"));
    const { totalRecurringMonthly, totalOneTime } = calculateTotals();
    const totalsByCurrency = calculateTotalsByCurrency();

    if (currentDisplayMode === DISPLAY_MODE.USD) {
        document.getElementById("recurringSectionTotal").textContent = `${formatPrimaryCurrency(totalRecurringMonthly)}/mo`;
        document.getElementById("oneTimeSectionTotal").textContent = formatPrimaryCurrency(totalOneTime);
    } else {
        document.getElementById("recurringSectionTotal").textContent = `${formatMixedCurrencySummary(totalsByCurrency.recurring)}/mo`;
        document.getElementById("oneTimeSectionTotal").textContent = formatMixedCurrencySummary(totalsByCurrency.oneTime);
    }

    const recurringHTML = recurringExpenses.map(renderExpenseItem).join("");
    const oneTimeHTML = oneTimeExpenses.map(renderExpenseItem).join("");

    document.getElementById("recurringList").innerHTML = recurringHTML;
    document.getElementById("oneTimeList").innerHTML = oneTimeHTML;
}

function refreshUI() {
    updateTimelineUI();
    renderDashboard();
    renderCategoryChart();
    renderExpenses();
}

function setupAddExpenseForm() {
    const form = document.getElementById("addExpenseForm");
    const dateInput = document.getElementById("dateInput");
    const typeInput = document.getElementById("typeInput");
    const periodInput = document.getElementById("periodInput");
    const categoryInput = document.getElementById("categoryInput");

    dateInput.value = new Date().toISOString().slice(0, 10);

    function syncPeriodState() {
        const isRecurring = typeInput.value === "recurring";
        periodInput.disabled = !isRecurring;
        periodInput.required = isRecurring;
    }

    syncPeriodState();
    typeInput.addEventListener("change", syncPeriodState);

    form.addEventListener("submit", (event) => {
        event.preventDefault();

        const name = document.getElementById("expenseNameInput").value.trim();
        const vendor = document.getElementById("vendorInput").value.trim();
        const amount = Number(document.getElementById("amountInput").value);
        const currency = document.getElementById("currencyInput").value;
        const type = typeInput.value;
        const date = dateInput.value;
        const category = categoryInput.value;
        const period = periodInput.value;

        if (!name || !vendor || !Number.isFinite(amount) || amount <= 0 || !date) {
            return;
        }

        const newExpense = {
            name,
            vendor,
            amount,
            currency,
            type,
            category,
            date
        };

        if (type === "recurring") {
            newExpense.period = period;
            newExpense.recurrenceKey = getExpenseRecurrenceKey(newExpense);
        }

        expenses.push(newExpense);
        setupTimelineForCurrentData();
        form.reset();
        dateInput.value = new Date().toISOString().slice(0, 10);
        categoryInput.value = "AI/Software";
        syncPeriodState();
        refreshUI();
        updateSyncStatus("Added locally in browser memory only. Run refresh workflow to persist to data files.", "warn");
    });
}

function setupFilters() {
    const filterBtns = document.querySelectorAll(".filters .filter-btn");
    const expenseSections = document.querySelectorAll(".expenses-section");

    filterBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
            filterBtns.forEach((b) => b.classList.remove("active"));
            btn.classList.add("active");

            const filter = btn.getAttribute("data-filter");
            currentTypeFilter = filter || "all";
            const allItems = document.querySelectorAll(".expense-item");

            if (filter === "all") {
                allItems.forEach((item) => item.classList.remove("hidden"));
                expenseSections.forEach((section) => section.classList.remove("hidden"));
            } else {
                expenseSections.forEach((section) => {
                    const sectionType = section.querySelector(".expense-list").id.includes("recurring")
                        ? "recurring"
                        : "one-time";

                    if (filter === "recurring" && sectionType === "one-time") {
                        section.classList.add("hidden");
                    } else if (filter === "one-time" && sectionType === "recurring") {
                        section.classList.add("hidden");
                    } else {
                        section.classList.remove("hidden");
                    }
                });
            }

            renderCategoryChart();
        });
    });
}

function setupCurrencyToggle() {
    const toggle = document.getElementById("currencyToggle");
    if (!toggle) {
        return;
    }

    const buttons = toggle.querySelectorAll(".currency-btn");
    buttons.forEach((button) => {
        button.addEventListener("click", () => {
            const selectedMode = button.getAttribute("data-mode");
            if (!selectedMode || selectedMode === currentDisplayMode) {
                return;
            }

            currentDisplayMode = selectedMode;
            buttons.forEach((btn) => btn.classList.remove("active"));
            button.classList.add("active");
            refreshUI();
        });
    });
}

function setupRefreshButton() {
    const refreshButton = document.getElementById("refreshTrackerBtn");
    if (!refreshButton) {
        return;
    }
    refreshButton.addEventListener("click", async () => {
        refreshButton.disabled = true;
        refreshButton.textContent = "Refreshing...";
        updateSyncStatus("Reloading tracker from local data files...", "info");
        try {
            await refreshDataFromFiles(true);
        } finally {
            refreshButton.disabled = false;
            refreshButton.textContent = "Refresh";
        }
    });
}

function setupTimelineSlider() {
    const slider = document.getElementById("timelineSlider");
    if (!slider) {
        return;
    }
    slider.addEventListener("input", () => {
        if (!timelineBounds) {
            return;
        }
        currentTimelineMonths = Number(slider.value) || timelineBounds.maxMonths;
        refreshUI();
    });
}

function setupExpenseSourceOpen() {
    function buildSourceUrl(sourceFile) {
        const normalized = String(sourceFile || "").trim().replace(/\\/g, "/");
        const encodedRelativePath = normalized
            .split("/")
            .filter((segment) => segment.length > 0)
            .map((segment) => encodeURIComponent(segment))
            .join("/");
        const baseDir = new URL("./", window.location.href);
        return new URL(encodedRelativePath, baseDir);
    }

    document.addEventListener("dblclick", (event) => {
        const expenseItem = event.target.closest(".expense-item");
        if (!expenseItem) {
            return;
        }

        const sourceFile = expenseItem.getAttribute("data-source-file");
        if (!sourceFile) {
            // #region agent log
            debugLog("ui-pre-fix", "H4", "app.js:setupExpenseSourceOpen", "Double-click without source file", {
                hasSource: false
            });
            // #endregion
            updateSyncStatus("No source file linked for this expense yet.", "warn");
            return;
        }

        try {
            // #region agent log
            debugLog("ui-pre-fix", "H4", "app.js:setupExpenseSourceOpen", "Opening source file from UI", {
                sourceFile
            });
            // #endregion
            const sourceUrl = buildSourceUrl(sourceFile);
            const opened = window.open(sourceUrl.toString(), "_blank");
            if (!opened) {
                window.location.href = sourceUrl.toString();
            }
            updateSyncStatus("Opening source file...", "success");
        } catch (error) {
            updateSyncStatus("Could not open source file path.", "error");
            console.error(error);
        }
    });
}

async function init() {
    refreshUI();
    setupCurrencyToggle();
    setupAddExpenseForm();
    setupFilters();
    setupTimelineSlider();
    setupRefreshButton();
    setupExpenseSourceOpen();
    await refreshDataFromFiles(false);
}

init();
