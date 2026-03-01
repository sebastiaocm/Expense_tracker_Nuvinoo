#!/usr/bin/env python3

import hashlib
import json
import os
import re
import subprocess
import tempfile
import urllib.error
import urllib.request
from email import policy
from email.parser import BytesParser
from datetime import datetime, timezone
from html import unescape as html_unescape
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
PRIMARY_INBOX_DIR = ROOT_DIR / "_Expense-inbox"
LEGACY_INBOX_DIR = ROOT_DIR / "expense-inbox"
DATA_DIR = ROOT_DIR / "data"
LOGS_DIR = ROOT_DIR / "logs"
EXPENSES_PATH = DATA_DIR / "expenses.json"
SYNC_STATE_PATH = DATA_DIR / "sync-state.json"
EXPENSES_JS_PATH = DATA_DIR / "expenses-data.js"
SYNC_STATE_JS_PATH = DATA_DIR / "sync-state-data.js"
CONFIG_PATH = DATA_DIR / "expense-config.json"
HISTORY_LOG_PATH = LOGS_DIR / "refresh-history.log"

TEXT_EXTENSIONS = {".eml", ".txt", ".md", ".html", ".htm", ".csv"}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif"}
SUPPORTED_EXTENSIONS = TEXT_EXTENSIONS | IMAGE_EXTENSIONS
PARSER_VERSION = 6
DEFAULT_OLLAMA_BASE_URL = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434")
DEFAULT_OLLAMA_MODEL = os.environ.get("OLLAMA_MODEL", "llama3.1")
DEFAULT_OLLAMA_TIMEOUT_MS = int(os.environ.get("OLLAMA_TIMEOUT_MS", "120000"))
DEFAULT_MIN_PARSE_CONFIDENCE = float(os.environ.get("MIN_PARSE_CONFIDENCE", "0.35"))
ALLOWED_CURRENCIES = {"USD", "CHF", "EUR"}
ALLOWED_TYPES = {"recurring", "one-time"}
ALLOWED_PERIODS = {"monthly", "yearly"}
ALLOWED_CATEGORIES = {
    "AI/Software",
    "Cloud Storage",
    "Infrastructure/Dev/Backend",
    "Marketing/Sales",
    "Hardware",
    "Transport",
    "Other",
}
DEBUG_LOG_PATH = Path("/Users/scm/Library/CloudStorage/GoogleDrive-carvalhomartins.sebastiao@gmail.com/My Drive/_Nuvinoo/1. Management/1. General/2. Expenses/.cursor/debug-b9b8b1.log")


def ensure_dir(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)


def read_json(path: Path, fallback):
    if not path.exists():
        return fallback
    try:
        raw = path.read_text(encoding="utf-8").strip()
        if not raw:
            return fallback
        return json.loads(raw)
    except Exception:
        return fallback


def write_json(path: Path, value) -> None:
    path.write_text(f"{json.dumps(value, indent=2)}\n", encoding="utf-8")


def write_js_data(path: Path, global_name: str, value) -> None:
    payload = json.dumps(value, indent=2)
    path.write_text(f"window.{global_name} = {payload};\n", encoding="utf-8")


def debug_log(run_id: str, hypothesis_id: str, location: str, message: str, data: Dict) -> None:
    payload = {
        "sessionId": "b9b8b1",
        "runId": run_id,
        "hypothesisId": hypothesis_id,
        "location": location,
        "message": message,
        "data": data,
        "timestamp": int(datetime.now(tz=timezone.utc).timestamp() * 1000),
    }
    with DEBUG_LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(f"{json.dumps(payload, ensure_ascii=True)}\n")


def command_exists(name: str) -> bool:
    result = subprocess.run(["which", name], capture_output=True, text=True)
    return result.returncode == 0


def get_created_ms(path: Path) -> int:
    stat = path.stat()
    created = getattr(stat, "st_birthtime", 0) or stat.st_ctime or stat.st_mtime
    return int(created * 1000)


def file_hash(path: Path) -> str:
    digest = hashlib.sha256()
    digest.update(path.read_bytes())
    return digest.hexdigest()


def normalize_text(text: str) -> str:
    text = text.replace("\r", "\n")
    text = re.sub(r"\n{2,}", "\n", text)
    text = re.sub(r"[ \t]{2,}", " ", text)
    return text.strip()


def truncate_for_prompt(text: str, max_chars: int = 16000) -> str:
    value = str(text or "")
    if len(value) <= max_chars:
        return value
    return f"{value[:max_chars]}\n\n[TRUNCATED]"


def clean_text_for_llm(text: str) -> str:
    value = str(text or "")
    # Remove invisible formatting and bidi/control characters that often pollute email bodies.
    value = re.sub(r"[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u034f]", "", value)
    # Replace dense tracking links with a compact marker to keep semantic context but reduce noise.
    value = re.sub(r"https?://[^\s>]+", "[link]", value)
    return normalize_text(value)


def safe_parse_json_object(raw_text: str) -> Optional[Any]:
    text = str(raw_text or "").strip()
    if not text:
        return None
    try:
        data = json.loads(text)
        return data if isinstance(data, (dict, list)) else None
    except Exception:
        pass

    first_brace = text.find("{")
    first_bracket = text.find("[")
    starts = [value for value in (first_brace, first_bracket) if value >= 0]
    if not starts:
        return None
    start_index = min(starts)
    open_char = text[start_index]
    close_char = "}" if open_char == "{" else "]"

    depth = 0
    for i in range(start_index, len(text)):
        ch = text[i]
        if ch == open_char:
            depth += 1
        elif ch == close_char:
            depth -= 1
            if depth == 0:
                candidate = text[start_index : i + 1]
                try:
                    data = json.loads(candidate)
                    return data if isinstance(data, (dict, list)) else None
                except Exception:
                    return None
    return None


def normalize_iso_date(value: Any, fallback_date: str) -> str:
    candidate = str(value or "").strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", candidate):
        return candidate
    try:
        normalized = datetime.fromisoformat(candidate.replace("Z", "+00:00")).strftime("%Y-%m-%d")
        return normalized
    except Exception:
        return fallback_date


def normalize_recurrence_key_part(value: Any) -> str:
    normalized = re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()
    compact = re.sub(r"\s+", "-", normalized)
    return compact or "unknown"


def build_recurrence_key(vendor: Any, name: Any) -> str:
    return f"{normalize_recurrence_key_part(vendor)}::{normalize_recurrence_key_part(name)}"


def normalize_model_expense(model_data: Optional[Dict[str, Any]], fallback_date: str) -> Tuple[Optional[Dict], Optional[str]]:
    if not isinstance(model_data, dict):
        return None, "Model did not return a JSON object."

    try:
        amount = float(model_data.get("amount"))
    except Exception:
        return None, "Model returned an invalid amount."
    if amount == 0:
        return None, "Model returned an invalid amount."

    currency = str(model_data.get("currency", "")).strip().upper()
    if currency not in ALLOWED_CURRENCIES:
        return None, "Model returned an unsupported currency."

    typ = str(model_data.get("type", "")).strip().lower()
    if typ not in ALLOWED_TYPES:
        return None, "Model returned an invalid type."

    period = None
    if typ == "recurring":
        period_value = str(model_data.get("period") or "monthly").strip().lower()
        period = period_value if period_value in ALLOWED_PERIODS else "monthly"

    category = str(model_data.get("category") or "Other").strip()
    category = category if category in ALLOWED_CATEGORIES else "Other"

    name = (str(model_data.get("name") or "Imported Expense").strip() or "Imported Expense")[:120]
    vendor = (str(model_data.get("vendor") or "Unknown Vendor").strip() or "Unknown Vendor")[:120]

    expense = {
        "name": name,
        "vendor": vendor,
        "amount": round(amount, 2),
        "currency": currency,
        "type": typ,
        "category": category,
        "date": normalize_iso_date(model_data.get("date"), fallback_date),
    }
    if typ == "recurring":
        expense["period"] = period or "monthly"
        expense["recurrenceKey"] = build_recurrence_key(vendor, name)

    try:
        confidence = float(model_data.get("confidence"))
        expense["parseConfidence"] = max(0.0, min(1.0, confidence))
    except Exception:
        pass

    return expense, None


def normalize_model_expenses(
    model_payload: Any, fallback_date: str, min_confidence: float
) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
    if isinstance(model_payload, list):
        candidates = model_payload
    elif isinstance(model_payload, dict):
        if isinstance(model_payload.get("expenses"), list):
            candidates = model_payload.get("expenses", [])
        elif any(
            key in model_payload
            for key in ("name", "vendor", "amount", "currency", "date", "type", "category")
        ):
            candidates = [model_payload]
        else:
            return None, "Model JSON does not contain an 'expenses' list."
    else:
        return None, "Model did not return JSON in expected structure."

    normalized: List[Dict[str, Any]] = []
    seen_signatures = set()
    for idx, raw_item in enumerate(candidates):
        expense, parse_error = normalize_model_expense(raw_item, fallback_date)
        if not expense:
            return None, f"Expense #{idx + 1} invalid: {parse_error}"

        confidence = expense.get("parseConfidence")
        if isinstance(confidence, (int, float)) and confidence < min_confidence:
            return None, (
                f"Expense #{idx + 1} confidence {confidence:.2f} below minimum "
                f"{min_confidence:.2f}"
            )

        signature = "|".join(
            [
                str(expense.get("vendor", "")).strip().lower(),
                f"{float(expense.get('amount', 0)):.2f}",
                str(expense.get("currency", "")).strip().upper(),
                str(expense.get("date", "")).strip(),
                str(expense.get("type", "")).strip().lower(),
                str(expense.get("name", "")).strip().lower(),
            ]
        )
        if signature in seen_signatures:
            continue
        seen_signatures.add(signature)
        normalized.append(expense)

    if not normalized:
        return None, "No expenses extracted from model output."

    return normalized, None


def normalize_classification(model_payload: Any) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    if not isinstance(model_payload, dict):
        return None, "Classifier did not return a JSON object."

    should_extract = bool(model_payload.get("should_extract"))
    direction = str(model_payload.get("direction", "unknown")).strip().lower()
    if direction not in {"expense", "refund", "unknown"}:
        direction = "unknown"

    confidence_value = model_payload.get("confidence", 0)
    try:
        confidence = float(confidence_value)
    except Exception:
        confidence = 0.0
    confidence = max(0.0, min(1.0, confidence))

    reason = str(model_payload.get("reason", "")).strip()[:300]
    return {
        "should_extract": should_extract,
        "direction": direction,
        "confidence": confidence,
        "reason": reason,
    }, None


def build_classification_prompt(path: Path, created_ms: int, text: str) -> str:
    fallback_date = datetime.fromtimestamp(created_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
    source_file = path.relative_to(ROOT_DIR).as_posix()
    compact_text = truncate_for_prompt(clean_text_for_llm(text), max_chars=12000)
    return f"""
You are a document classifier for accounting ingestion.
Decide if this document contains a real, billable expense transaction for bookkeeping.
Return STRICT JSON only.

Schema:
{{
  "should_extract": boolean,
  "direction": "expense" | "refund" | "unknown",
  "confidence": number,
  "reason": string
}}

Rules:
- should_extract = true only when there is evidence of an actual charge/refund amount.
- For welcome, onboarding, shipment notice, project status, marketing, policy updates: should_extract=false.
- direction="refund" only when refund/reversal/credit-note is explicit.
- confidence must be 0..1.

Document metadata:
- source_file: "{source_file}"
- fallback_date: "{fallback_date}"

Document content:
{compact_text}
""".strip()


def build_extraction_prompt(path: Path, created_ms: int, text: str) -> str:
    fallback_date = datetime.fromtimestamp(created_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
    source_file = path.relative_to(ROOT_DIR).as_posix()
    compact_text = truncate_for_prompt(clean_text_for_llm(text))
    return f"""
You are an expense extraction engine. Extract ONE bookkeeping transaction from the document below.
Return STRICT JSON only (no markdown, no explanation, no code fences).

Schema:
{{
  "expenses": [{{
    "name": string,
    "vendor": string,
    "amount": number,
    "currency": "USD" | "CHF" | "EUR",
    "date": "YYYY-MM-DD",
    "type": "recurring" | "one-time",
    "period": "monthly" | "yearly" | null,
    "category": "AI/Software" | "Cloud Storage" | "Infrastructure/Dev/Backend" | "Marketing/Sales" | "Hardware" | "Transport" | "Other",
    "confidence": number
  }}]
}}

Rules:
- Use only information from the document text.
- Extract only the final payable business transaction, not line items.
- Do not return subtotal/tax/VAT/shipping as separate entries.
- If document is not a real billable transaction, return {{"expenses":[]}}.
- Amount should be absolute numeric value (no sign); sign will be normalized by downstream logic.
- Confidence must be between 0 and 1.
- If type is "one-time", set period to null.
- If type is "recurring" and period is unclear, set period to "monthly".
- Use fallback date "{fallback_date}" only if no better date appears.
- Prefer merchant/entity names as vendor.

Document metadata:
- source_file: "{source_file}"
- fallback_date: "{fallback_date}"

Document content:
{compact_text}
""".strip()


def call_ollama_json(runtime_config: Dict, prompt: str) -> Tuple[Optional[Any], Optional[str]]:
    payload = {
        "model": runtime_config["model"],
        "prompt": prompt,
        "stream": False,
        "format": "json",
        "options": {"temperature": 0},
    }
    base_url = str(runtime_config["baseUrl"]).rstrip("/")
    request = urllib.request.Request(
        f"{base_url}/api/generate",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    timeout_seconds = max(1, int(runtime_config["timeoutMs"]) // 1000)
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            raw_body = response.read().decode("utf-8", errors="replace")
    except urllib.error.URLError as error:
        return None, f"Ollama call failed: {error}"
    except Exception as error:
        return None, f"Ollama call failed: {error}"

    try:
        api_payload = json.loads(raw_body)
        model_text = str(api_payload.get("response", ""))
    except Exception as error:
        return None, f"Ollama call failed: invalid API response ({error})"

    model_data = safe_parse_json_object(model_text)
    if model_data is None:
        return None, "Ollama call failed: model did not return parseable JSON."
    return model_data, None


def ollama_extract_expense(
    path: Path, created_ms: int, text: str, runtime_config: Dict
) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
    classification_prompt = build_classification_prompt(path, created_ms, text)
    classification_payload, classify_error = call_ollama_json(runtime_config, classification_prompt)
    if classify_error:
        return None, f"Classification failed: {classify_error}"
    classification, classify_norm_error = normalize_classification(classification_payload)
    if classify_norm_error:
        return None, f"Classification failed: {classify_norm_error}"
    if not classification.get("should_extract"):
        return [], None

    extraction_prompt = build_extraction_prompt(path, created_ms, text)
    model_data, extraction_error = call_ollama_json(runtime_config, extraction_prompt)
    if extraction_error:
        return None, f"Extraction failed: {extraction_error}"

    fallback_date = datetime.fromtimestamp(created_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
    expenses, parse_error = normalize_model_expenses(
        model_data, fallback_date, float(runtime_config["minParseConfidence"])
    )
    if not expenses:
        return None, parse_error

    direction = str(classification.get("direction", "unknown"))
    source_path = path.relative_to(ROOT_DIR).as_posix()
    for expense in expenses:
        amount = abs(float(expense.get("amount", 0) or 0))
        if direction == "refund":
            expense["amount"] = -amount
            expense["type"] = "one-time"
            expense.pop("period", None)
            expense.pop("recurrenceKey", None)
        else:
            expense["amount"] = amount
        expense["sourceFile"] = source_path
        expense["sourceCreatedMs"] = created_ms
    return expenses, None


def strip_likely_encoded_email_noise(raw_text: str) -> str:
    lines = str(raw_text or "").replace("\r\n", "\n").split("\n")
    kept = []
    in_base64_part = False

    for line in lines:
        trimmed = line.strip()

        if re.match(r"^--[^-\s]", trimmed):
            in_base64_part = False
            kept.append(line)
            continue

        if re.search(r"^Content-Transfer-Encoding:\s*base64\b", trimmed, re.IGNORECASE):
            in_base64_part = True
            continue

        if in_base64_part:
            continue

        looks_like_base64_line = (
            len(trimmed) >= 60
            and re.search(r"\s", trimmed) is None
            and re.fullmatch(r"[A-Za-z0-9+/=]+", trimmed) is not None
        )
        if looks_like_base64_line:
            continue

        kept.append(line)

    return "\n".join(kept)


def html_to_text(html: str) -> str:
    without_scripts = re.sub(r"(?is)<(script|style).*?>.*?</\1>", " ", str(html or ""))
    without_tags = re.sub(r"(?is)<[^>]+>", " ", without_scripts)
    without_entities = html_unescape(without_tags)
    return normalize_text(without_entities)


def run_tesseract_on_bytes(image_bytes: bytes, suffix: str, psm: Optional[int] = None) -> str:
    if not image_bytes:
        return ""
    tmp_path: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tmp_file:
            tmp_file.write(image_bytes)
            tmp_path = Path(tmp_file.name)
        return run_tesseract(tmp_path, psm=psm)
    except Exception:
        return ""
    finally:
        if tmp_path and tmp_path.exists():
            try:
                tmp_path.unlink()
            except Exception:
                pass


def extract_pdf_text_from_bytes(pdf_bytes: bytes) -> str:
    if not pdf_bytes:
        return ""
    if not command_exists("pdftotext"):
        return ""

    tmp_pdf: Optional[Path] = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".pdf") as tmp_file:
            tmp_file.write(pdf_bytes)
            tmp_pdf = Path(tmp_file.name)
        result = subprocess.run(
            ["pdftotext", "-layout", str(tmp_pdf), "-"],
            capture_output=True,
            text=True,
            check=False,
        )
        return normalize_text(result.stdout)
    except Exception:
        return ""
    finally:
        if tmp_pdf and tmp_pdf.exists():
            try:
                tmp_pdf.unlink()
            except Exception:
                pass


def extract_attachment_text(
    part: Any, ocr_available: bool
) -> str:
    content_type = (part.get_content_type() or "").lower()
    filename = str(part.get_filename() or "").lower()
    payload = part.get_payload(decode=True) or b""
    if not payload:
        return ""

    if content_type.startswith("text/") or filename.endswith((".txt", ".csv", ".md")):
        charset = part.get_content_charset() or "utf-8"
        try:
            decoded = payload.decode(charset, errors="replace")
        except Exception:
            decoded = payload.decode("utf-8", errors="replace")
        return normalize_text(decoded)

    if content_type == "text/html" or filename.endswith((".html", ".htm")):
        charset = part.get_content_charset() or "utf-8"
        try:
            decoded = payload.decode(charset, errors="replace")
        except Exception:
            decoded = payload.decode("utf-8", errors="replace")
        return html_to_text(decoded)

    if content_type == "application/pdf" or filename.endswith(".pdf"):
        return extract_pdf_text_from_bytes(payload)

    image_suffixes = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic", ".heif")
    if ocr_available and (content_type.startswith("image/") or filename.endswith(image_suffixes)):
        suffix = ".img"
        for ext in image_suffixes:
            if filename.endswith(ext):
                suffix = ext
                break
        return run_tesseract_on_bytes(payload, suffix=suffix)

    return ""


def extract_text_from_eml(path: Path, ocr_available: bool) -> str:
    try:
        raw_bytes = path.read_bytes()
        message = BytesParser(policy=policy.default).parsebytes(raw_bytes)
    except Exception:
        try:
            raw_text = path.read_text(encoding="utf-8", errors="ignore")
            return normalize_text(strip_likely_encoded_email_noise(raw_text))
        except Exception:
            return ""

    text_parts: List[str] = []
    html_parts: List[str] = []
    attachment_parts: List[str] = []

    for part in message.walk():
        if part.is_multipart():
            continue
        content_type = (part.get_content_type() or "").lower()
        disposition = str(part.get_content_disposition() or "").lower()
        filename = str(part.get_filename() or "").strip()
        is_attachment = disposition == "attachment" or bool(filename)

        if is_attachment:
            attachment_text = extract_attachment_text(part, ocr_available=ocr_available)
            if attachment_text:
                attachment_parts.append(attachment_text)
            continue

        payload = part.get_payload(decode=True)
        if payload is None:
            try:
                payload = part.get_payload().encode("utf-8", errors="ignore")
            except Exception:
                payload = b""
        charset = part.get_content_charset() or "utf-8"
        try:
            decoded = payload.decode(charset, errors="replace")
        except Exception:
            decoded = payload.decode("utf-8", errors="replace")

        if content_type == "text/plain":
            text_parts.append(decoded)
        elif content_type == "text/html":
            html_parts.append(decoded)

    merged_sections: List[str] = []
    if text_parts:
        merged_sections.append("\n".join(text_parts))
    if html_parts:
        merged_sections.append(html_to_text("\n".join(html_parts)))
    if attachment_parts:
        merged_sections.append("\n".join(attachment_parts))

    if not merged_sections:
        try:
            raw_text = raw_bytes.decode("utf-8", errors="ignore")
            return normalize_text(strip_likely_encoded_email_noise(raw_text))
        except Exception:
            return ""

    return normalize_text("\n".join(merged_sections))


def run_tesseract(path: Path, psm: Optional[int] = None) -> str:
    command = ["tesseract", str(path), "stdout"]
    if psm is not None:
        command.extend(["--psm", str(psm)])
    try:
        result = subprocess.run(
            command,
            capture_output=True,
            text=True,
            check=False,
        )
        return normalize_text(result.stdout)
    except Exception:
        return ""


def extract_text_with_ocr_fallback(path: Path) -> str:
    outputs = [
        run_tesseract(path, None),
        run_tesseract(path, 6),
        run_tesseract(path, 11),
    ]
    non_empty = [value for value in outputs if value]
    if not non_empty:
        return ""

    unique_blocks: List[str] = []
    seen = set()
    for block in non_empty:
        key = block.strip()
        if key in seen:
            continue
        seen.add(key)
        unique_blocks.append(block)

    if len(unique_blocks) == 1:
        return unique_blocks[0]

    return normalize_text("\n\n".join(unique_blocks))


def parse_number(text: str) -> Optional[float]:
    compact = re.sub(r"[^\d,.\-]", "", text)
    last_dot = compact.rfind(".")
    last_comma = compact.rfind(",")
    if last_dot >= 0 and last_comma >= 0:
        compact = compact.replace(",", "") if last_dot > last_comma else compact.replace(".", "").replace(",", ".")
    elif last_comma >= 0 and last_dot == -1:
        compact = compact.replace(",", ".")
    try:
        value = float(compact)
        return value if value > 0 else None
    except ValueError:
        return None


def amount_candidates(text: str) -> List[Tuple[str, float]]:
    candidates = []
    patterns = [
        re.compile(r"(USD|CHF|EUR)\s*([0-9][0-9.,]*)", re.IGNORECASE),
        re.compile(r"(\$|€|CHF)\s*([0-9][0-9.,]*)", re.IGNORECASE),
        re.compile(r"([0-9][0-9.,]*)\s*(USD|CHF|EUR)", re.IGNORECASE),
    ]
    for pattern in patterns:
        for match in pattern.finditer(text):
            a, b = match.group(1), match.group(2)
            if re.search(r"\d", a):
                raw_amount, raw_currency = a, b
            else:
                raw_amount, raw_currency = b, a
            amount = parse_number(raw_amount)
            if amount is None:
                continue
            currency = raw_currency.upper()
            if currency == "$":
                currency = "USD"
            elif currency == "€":
                currency = "EUR"
            candidates.append((currency, round(amount, 2)))
    return candidates


def best_amount(text: str, fallback_currency: str) -> Tuple[Optional[float], str]:
    all_candidates = amount_candidates(text)
    if not all_candidates:
        return None, fallback_currency
    priority_lines = [
        line.strip()
        for line in text.splitlines()
        if re.search(r"\b(total|amount|charged|payment|invoice|receipt)\b", line, re.IGNORECASE)
    ]
    priority_candidates = amount_candidates("\n".join(priority_lines)) if priority_lines else []
    source = priority_candidates if priority_candidates else all_candidates

    ranked: Dict[Tuple[str, float], int] = {}
    for currency, amount in source:
        key = (currency, amount)
        ranked[key] = ranked.get(key, 0) + 1

    best = sorted(ranked.items(), key=lambda item: (-item[1], -item[0][1]))[0][0]
    return best[1], best[0]


def iso_date(year: int, month: int, day: int) -> Optional[str]:
    try:
        dt = datetime(year, month, day, tzinfo=timezone.utc)
        return dt.strftime("%Y-%m-%d")
    except ValueError:
        return None


def parse_date(text: str, fallback_date: str) -> str:
    for m in re.finditer(r"\b(20\d{2})[-/.](0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])\b", text):
        found = iso_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if found:
            return found
    for m in re.finditer(r"\b(0?[1-9]|[12]\d|3[01])[-/.](0?[1-9]|1[0-2])[-/.](20\d{2})\b", text):
        found = iso_date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        if found:
            return found
    month_map = {
        "jan": 1, "january": 1, "feb": 2, "february": 2, "mar": 3, "march": 3,
        "apr": 4, "april": 4, "may": 5, "jun": 6, "june": 6, "jul": 7, "july": 7,
        "aug": 8, "august": 8, "sep": 9, "sept": 9, "september": 9, "oct": 10,
        "october": 10, "nov": 11, "november": 11, "dec": 12, "december": 12
    }
    for m in re.finditer(r"\b([A-Za-z]{3,9})\s+([0-3]?\d),?\s+(20\d{2})\b", text):
        month = month_map.get(m.group(1).lower())
        if not month:
            continue
        found = iso_date(int(m.group(3)), month, int(m.group(2)))
        if found:
            return found
    return fallback_date


def vendor_category_name(text_lower: str, config: Dict) -> Tuple[str, str, Optional[str]]:
    for mapping in config.get("vendorMappings", []):
        token = str(mapping.get("match", "")).lower()
        if token and token in text_lower:
            return (
                mapping.get("vendor", "Unknown Vendor"),
                mapping.get("category", "Other"),
                mapping.get("name"),
            )

    for mapping in config.get("keywordCategoryMappings", []):
        token = str(mapping.get("match", "")).lower()
        if token and token in text_lower:
            return ("Unknown Vendor", mapping.get("category", "Other"), None)

    return ("Unknown Vendor", "Other", None)


def guess_type_period(text_lower: str, config: Dict) -> Tuple[str, Optional[str]]:
    recurring_hints = [str(x).lower() for x in config.get("recurringHints", [])]
    yearly_hints = [str(x).lower() for x in config.get("yearlyHints", [])]
    is_recurring = any(h in text_lower for h in recurring_hints)
    if not is_recurring:
        return "one-time", None
    is_yearly = any(h in text_lower for h in yearly_hints)
    return "recurring", "yearly" if is_yearly else "monthly"


def is_refund_like_text(text_lower: str, config: Dict) -> bool:
    default_hints = ["refund", "refunded", "reimbursement", "reimbursed", "chargeback", "returned", "money back"]
    configured_hints = [str(x).lower() for x in config.get("refundHints", []) if str(x).strip()]
    hints = configured_hints if configured_hints else default_hints
    return any(hint and hint in text_lower for hint in hints)


def email_subject(raw_text: str) -> Optional[str]:
    m = re.search(r"^subject:\s*(.+)$", raw_text, re.IGNORECASE | re.MULTILINE)
    return normalize_text(m.group(1)) if m else None


def expense_key(expense: Dict) -> str:
    return "|".join(
        [
            str(expense.get("vendor", "")).strip().lower(),
            f"{float(expense.get('amount', 0)):.2f}",
            str(expense.get("currency", "")).strip().upper(),
            str(expense.get("date", "")).strip(),
            str(expense.get("type", "")).strip().lower(),
        ]
    )


def extract_text(path: Path, ocr_available: bool) -> str:
    ext = path.suffix.lower()
    if ext in TEXT_EXTENSIONS:
        try:
            if ext == ".eml":
                return extract_text_from_eml(path, ocr_available=ocr_available)
            raw_text = path.read_text(encoding="utf-8", errors="ignore")
            return normalize_text(raw_text)
        except Exception:
            return ""
    if ext in IMAGE_EXTENSIONS and ocr_available:
        return extract_text_with_ocr_fallback(path)
    return ""


def extract_expense(
    path: Path, created_ms: int, text: str, runtime_config: Dict
) -> Tuple[Optional[List[Dict[str, Any]]], Optional[str]]:
    return ollama_extract_expense(path, created_ms, text, runtime_config)


def merge_records(existing: List[Dict], new_records: List[Dict]) -> List[Dict]:
    by_hash = {}
    for record in existing + new_records:
        h = record.get("hash")
        if h:
            by_hash[h] = record
    merged = list(by_hash.values())
    merged.sort(key=lambda x: int(x.get("createdMs", 0)), reverse=True)
    return merged[:5000]


def token_set(text: str) -> set:
    stop_words = {"from", "your", "invoice", "receipt", "the", "and", "for", "with", "new", "plan"}
    parts = re.sub(r"[^a-z0-9]+", " ", str(text or "").lower()).split()
    return {part for part in parts if len(part) >= 4 and part not in stop_words}


def date_diff_days(a: str, b: str) -> int:
    try:
        left = datetime.fromisoformat(a)
        right = datetime.fromisoformat(b)
        return abs((left - right).days)
    except Exception:
        return 365


def backfill_source_links(expenses: List[Dict]) -> int:
    source_rows = [row for row in expenses if row.get("sourceFile")]
    if not source_rows:
        return 0

    linked_count = 0

    for row in expenses:
        if row.get("sourceFile"):
            continue

        row_tokens = token_set(f"{row.get('name', '')} {row.get('vendor', '')}")
        best = None
        best_score = -1

        for candidate in source_rows:
            score = 0

            same_vendor = candidate.get("vendor") == row.get("vendor")
            same_category = candidate.get("category") == row.get("category")
            same_type = candidate.get("type") == row.get("type")
            days_apart = date_diff_days(str(candidate.get("date", "")), str(row.get("date", "")))
            candidate_text = f"{candidate.get('name', '')} {candidate.get('vendor', '')} {candidate.get('sourceFile', '')}"
            candidate_tokens = token_set(candidate_text)

            overlap = len(row_tokens.intersection(candidate_tokens))

            if same_vendor:
                score += 100
            if same_category:
                score += 35
            if same_type:
                score += 25
            score += max(0, 30 - days_apart)
            score += overlap * 40

            if score > best_score:
                best_score = score
                best = candidate

        if best and best_score >= 60:
            row["sourceFile"] = best.get("sourceFile")
            row["sourceCreatedMs"] = best.get("sourceCreatedMs")
            row["sourceHash"] = best.get("sourceHash")
            linked_count += 1

    return linked_count


def append_history(summary: Dict, started_ms: int, ended_ms: int) -> None:
    ensure_dir(LOGS_DIR)
    line = (
        f"[{datetime.now(tz=timezone.utc).isoformat()}] "
        f"durationMs={ended_ms - started_ms} scanned={summary['scanned']} "
        f"added={summary['added']} skipped={summary['skipped']} failed={summary['failed']}"
    )
    with HISTORY_LOG_PATH.open("a", encoding="utf-8") as f:
        f.write(f"{line}\n")


def normalize_text_for_match(value: str) -> str:
    cleaned = re.sub(r"=\?utf-8\?.*?\?=", "", str(value or ""), flags=re.IGNORECASE)
    cleaned = re.sub(r"[^a-z0-9]+", " ", cleaned.lower())
    return cleaned.strip()


def source_file_stem(source_file: str) -> str:
    normalized = str(source_file or "").replace("\\", "/")
    filename = normalized.split("/")[-1] if normalized else ""
    return re.sub(r"\.[^.]+$", "", filename)


def is_likely_email_subject_artifact(row: Dict) -> bool:
    raw_name = str(row.get("name", "")).strip()
    if not raw_name:
        return False
    if re.match(r"^=\?utf-8\?.*?\?=", raw_name, re.IGNORECASE):
        return True

    normalized_name = normalize_text_for_match(raw_name)
    subject_like_prefixes = (
        "your receipt",
        "new invoice",
        "payment successful",
        "thank you",
        "welcome to",
        "your refund",
    )
    if any(normalized_name.startswith(prefix) for prefix in subject_like_prefixes):
        return True

    source_file = row.get("sourceFile")
    if source_file:
        normalized_stem = normalize_text_for_match(source_file_stem(str(source_file)))
        if normalized_stem and normalized_name == normalized_stem:
            return True

    return False


def normalize_refund_direction(expenses: List[Dict], config: Dict) -> int:
    adjusted = 0
    for row in expenses:
        text_lower = " ".join(
            [
                str(row.get("name", "")),
                str(row.get("vendor", "")),
                str(row.get("sourceFile", "")),
            ]
        ).lower()

        if not is_refund_like_text(text_lower, config):
            continue

        amount = float(row.get("amount", 0) or 0)
        if amount > 0:
            row["amount"] = -abs(amount)
            row["type"] = "one-time"
            row.pop("period", None)
            adjusted += 1
    return adjusted


def prune_source_hash_duplicates(expenses: List[Dict]) -> int:
    by_hash: Dict[str, List[Dict]] = {}
    for expense in expenses:
        source_hash = expense.get("sourceHash")
        if not source_hash:
            continue
        by_hash.setdefault(str(source_hash), []).append(expense)

    to_remove_ids = set()
    for group in by_hash.values():
        if len(group) < 2:
            continue
        seen_signatures = set()
        for row in group:
            signature = "|".join(
                [
                    str(row.get("vendor", "")).strip().lower(),
                    f"{float(row.get('amount', 0)):.2f}",
                    str(row.get("currency", "")).strip().upper(),
                    str(row.get("date", "")).strip(),
                    str(row.get("type", "")).strip().lower(),
                ]
            )
            if signature in seen_signatures:
                to_remove_ids.add(id(row))
                continue
            seen_signatures.add(signature)

        artifacts = [row for row in group if is_likely_email_subject_artifact(row)]
        canonical_rows = [row for row in group if not is_likely_email_subject_artifact(row)]
        if artifacts and canonical_rows:
            for row in artifacts:
                to_remove_ids.add(id(row))

    if not to_remove_ids:
        return 0

    before = len(expenses)
    expenses[:] = [row for row in expenses if id(row) not in to_remove_ids]
    return before - len(expenses)


def main() -> None:
    started = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    run_id = f"refresh-{started}"
    ensure_dir(PRIMARY_INBOX_DIR)
    ensure_dir(DATA_DIR)
    ensure_dir(LOGS_DIR)

    config = read_json(
        CONFIG_PATH,
        {
            "ollamaBaseUrl": DEFAULT_OLLAMA_BASE_URL,
            "ollamaModel": DEFAULT_OLLAMA_MODEL,
            "ollamaTimeoutMs": DEFAULT_OLLAMA_TIMEOUT_MS,
            "minParseConfidence": DEFAULT_MIN_PARSE_CONFIDENCE,
        },
    )
    runtime_config = {
        "baseUrl": str(config.get("ollamaBaseUrl", DEFAULT_OLLAMA_BASE_URL)),
        "model": str(config.get("ollamaModel", DEFAULT_OLLAMA_MODEL)),
        "timeoutMs": int(config.get("ollamaTimeoutMs", DEFAULT_OLLAMA_TIMEOUT_MS) or DEFAULT_OLLAMA_TIMEOUT_MS),
        "minParseConfidence": float(config.get("minParseConfidence", DEFAULT_MIN_PARSE_CONFIDENCE)),
    }
    if runtime_config["timeoutMs"] <= 0:
        runtime_config["timeoutMs"] = DEFAULT_OLLAMA_TIMEOUT_MS
    if runtime_config["minParseConfidence"] < 0:
        runtime_config["minParseConfidence"] = 0
    if runtime_config["minParseConfidence"] > 1:
        runtime_config["minParseConfidence"] = 1
    expenses = read_json(EXPENSES_PATH, [])
    sync_state = read_json(
        SYNC_STATE_PATH,
        {
            "lastSuccessfulRunAt": None,
            "parserVersion": 1,
            "lastProcessedCreatedMs": 0,
            "processedFiles": [],
            "lastRunSummary": {"added": 0, "skipped": 0, "failed": 0},
        },
    )
    parser_version_changed = int(sync_state.get("parserVersion", 0) or 0) != PARSER_VERSION

    ocr_available = command_exists("tesseract")
    existing_keys = {expense_key(e) for e in expenses}
    previous_by_hash = {r["hash"]: r for r in sync_state.get("processedFiles", []) if r.get("hash")}

    inbox_dirs = [PRIMARY_INBOX_DIR]
    if LEGACY_INBOX_DIR.exists():
        inbox_dirs.append(LEGACY_INBOX_DIR)

    files = []
    for inbox_dir in inbox_dirs:
        for file in inbox_dir.rglob("*"):
            if file.is_file() and file.suffix.lower() in SUPPORTED_EXTENSIONS:
                files.append({"path": file, "createdMs": get_created_ms(file), "hash": file_hash(file)})
    files.sort(key=lambda x: x["createdMs"])
    # region agent log
    debug_log(
        run_id,
        "H5",
        "scripts/refresh-expenses.py:main",
        "Starting refresh scan and load",
        {
            "parserVersion": PARSER_VERSION,
            "existingExpenseCount": len(expenses),
            "trackedProcessedFiles": len(sync_state.get("processedFiles", [])),
            "scannedFileCount": len(files),
        },
    )
    # endregion

    summary = {
        "scanned": len(files),
        "added": 0,
        "updated": 0,
        "skipped": 0,
        "failed": 0,
        "removedStale": 0,
    }
    new_records = []
    last_processed_ms = int(sync_state.get("lastProcessedCreatedMs", 0) or 0)

    for file_info in files:
        old_record = previous_by_hash.get(file_info["hash"])
        should_retry = old_record and old_record.get("status") == "failed"
        is_new_by_date = file_info["createdMs"] > last_processed_ms
        never_seen = old_record is None
        should_process = is_new_by_date or never_seen or should_retry or parser_version_changed

        if not should_process:
            summary["skipped"] += 1
            continue

        text = extract_text(file_info["path"], ocr_available)
        rel_path = file_info["path"].relative_to(ROOT_DIR).as_posix()

        if not text:
            # region agent log
            debug_log(
                run_id,
                "H2",
                "scripts/refresh-expenses.py:main",
                "File produced no readable text",
                {"path": rel_path, "extension": file_info["path"].suffix.lower()},
            )
            # endregion
            summary["failed"] += 1
            new_records.append(
                {
                    "path": rel_path,
                    "hash": file_info["hash"],
                    "createdMs": file_info["createdMs"],
                    "status": "failed",
                    "error": "No readable text extracted.",
                    "processedAt": datetime.now(tz=timezone.utc).isoformat(),
                }
            )
            continue

        parsed_expenses, parse_error = extract_expense(
            file_info["path"], file_info["createdMs"], text, runtime_config
        )
        if parsed_expenses is None:
            # region agent log
            debug_log(
                run_id,
                "H2",
                "scripts/refresh-expenses.py:main",
                "Expense extraction failed",
                {
                    "path": rel_path,
                    "error": parse_error or "unknown",
                    "textPreview": text[:180],
                },
            )
            # endregion
            stale_rows = [
                row
                for row in expenses
                if row.get("sourceHash") == file_info["hash"] and is_likely_email_subject_artifact(row)
            ]
            if stale_rows:
                stale_ids = {id(row) for row in stale_rows}
                before_count = len(expenses)
                expenses[:] = [row for row in expenses if id(row) not in stale_ids]
                removed = before_count - len(expenses)
                summary["removedStale"] += removed

                # Rebuild keys after in-place removals so dedupe logic remains correct.
                existing_keys = {expense_key(e) for e in expenses}

            summary["failed"] += 1
            new_records.append(
                {
                    "path": rel_path,
                    "hash": file_info["hash"],
                    "createdMs": file_info["createdMs"],
                    "status": "failed",
                    "error": parse_error or "Could not classify expense.",
                    "processedAt": datetime.now(tz=timezone.utc).isoformat(),
                }
            )
            continue

        if len(parsed_expenses) == 0:
            summary["skipped"] += 1
            new_records.append(
                {
                    "path": rel_path,
                    "hash": file_info["hash"],
                    "createdMs": file_info["createdMs"],
                    "status": "skipped",
                    "error": "Document classified as non-expense.",
                    "processedAt": datetime.now(tz=timezone.utc).isoformat(),
                }
            )
            continue

        for parsed in parsed_expenses:
            parsed["sourceHash"] = file_info["hash"]

        existing_rows_by_source = [row for row in expenses if row.get("sourceHash") == file_info["hash"]]
        old_signatures = {
            json.dumps(
                {
                    "name": row.get("name"),
                    "vendor": row.get("vendor"),
                    "amount": row.get("amount"),
                    "currency": row.get("currency"),
                    "type": row.get("type"),
                    "period": row.get("period"),
                    "category": row.get("category"),
                    "date": row.get("date"),
                },
                sort_keys=True,
            )
            for row in existing_rows_by_source
        }
        if existing_rows_by_source:
            for row in existing_rows_by_source:
                existing_keys.discard(expense_key(row))
            expenses[:] = [row for row in expenses if row.get("sourceHash") != file_info["hash"]]

        added_from_file = 0
        skipped_from_file = 0
        for parsed_expense in parsed_expenses:
            key = expense_key(parsed_expense)
            if key in existing_keys:
                for existing in expenses:
                    if expense_key(existing) == key and not existing.get("sourceFile"):
                        existing["sourceFile"] = parsed_expense.get("sourceFile")
                        existing["sourceCreatedMs"] = parsed_expense.get("sourceCreatedMs")
                        existing["sourceHash"] = parsed_expense.get("sourceHash")
                        break
                skipped_from_file += 1
                continue

            expenses.append(parsed_expense)
            existing_keys.add(key)
            added_from_file += 1

        if existing_rows_by_source:
            new_signatures = {
                json.dumps(
                    {
                        "name": row.get("name"),
                        "vendor": row.get("vendor"),
                        "amount": row.get("amount"),
                        "currency": row.get("currency"),
                        "type": row.get("type"),
                        "period": row.get("period"),
                        "category": row.get("category"),
                        "date": row.get("date"),
                    },
                    sort_keys=True,
                )
                for row in parsed_expenses
            }
            changed = old_signatures != new_signatures
            summary["updated"] = int(summary.get("updated", 0)) + (1 if changed else 0)
            summary["skipped"] += skipped_from_file + (0 if changed else 1)
            status = "updated" if changed else "duplicate"
        else:
            summary["added"] += added_from_file
            summary["skipped"] += skipped_from_file
            status = "added" if added_from_file > 0 else "duplicate"

        new_records.append(
            {
                "path": rel_path,
                "hash": file_info["hash"],
                "createdMs": file_info["createdMs"],
                "status": status,
                "extractedCount": len(parsed_expenses),
                "processedAt": datetime.now(tz=timezone.utc).isoformat(),
            }
        )

    if files:
        max_created = max(item["createdMs"] for item in files)
        last_processed_ms = max(last_processed_ms, max_created)

    linked_existing = backfill_source_links(expenses)
    dropped_duplicates = prune_source_hash_duplicates(expenses)

    expenses.sort(key=lambda e: e.get("date", ""), reverse=True)
    write_json(EXPENSES_PATH, expenses)

    updated_state = {
        "lastSuccessfulRunAt": datetime.now(tz=timezone.utc).isoformat(),
        "parserVersion": PARSER_VERSION,
        "lastProcessedCreatedMs": last_processed_ms,
        "processedFiles": merge_records(sync_state.get("processedFiles", []), new_records),
        "lastRunSummary": {
            "added": summary["added"],
            "updated": int(summary.get("updated", 0)),
            "skipped": summary["skipped"],
            "failed": summary["failed"],
            "removedStale": summary["removedStale"],
            "droppedDuplicates": dropped_duplicates,
        },
    }
    write_json(SYNC_STATE_PATH, updated_state)
    write_js_data(EXPENSES_JS_PATH, "__EXPENSES_DATA__", expenses)
    write_js_data(SYNC_STATE_JS_PATH, "__SYNC_STATE_DATA__", updated_state)
    # region agent log
    debug_log(
        run_id,
        "H3",
        "scripts/refresh-expenses.py:main",
        "Completed dedupe and persistence",
        {
            "finalExpenseCount": len(expenses),
            "droppedDuplicates": dropped_duplicates,
            "linkedExisting": linked_existing,
            "runSummary": updated_state.get("lastRunSummary", {}),
        },
    )
    # endregion

    ended = int(datetime.now(tz=timezone.utc).timestamp() * 1000)
    append_history(summary, started, ended)

    print("Expense refresh complete.")
    print(f"Scanned: {summary['scanned']}")
    print(f"Added: {summary['added']}")
    print(f"Updated: {int(summary.get('updated', 0))}")
    print(f"Skipped: {summary['skipped']}")
    print(f"Failed: {summary['failed']}")
    print(f"Removed stale rows: {summary['removedStale']}")
    print(f"Linked existing rows: {linked_existing}")
    print(f"Dropped duplicate artifacts: {dropped_duplicates}")
    print(f"LLM parser: {runtime_config['model']} @ {runtime_config['baseUrl']}")
    print(f"Minimum parse confidence: {runtime_config['minParseConfidence']:.2f}")
    if not ocr_available:
        print("OCR note: tesseract not found, image files may fail without readable text.")
    if not command_exists("pdftotext"):
        print("PDF note: pdftotext not found, PDF attachments may be unreadable.")


if __name__ == "__main__":
    main()
