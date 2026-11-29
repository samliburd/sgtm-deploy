export function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}
const JSON_TOKEN_RE = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
export function highlightJson(prettyJson) {
    let out = '';
    let lastIndex = 0;
    for (const match of prettyJson.matchAll(JSON_TOKEN_RE)) {
        const idx = match.index ?? 0;
        if (idx > lastIndex) {
            out += escapeHtml(prettyJson.slice(lastIndex, idx));
        }
        const token = match[0];
        const colonSuffix = match[2];
        if (colonSuffix !== undefined) {
            const keyEnd = token.length - colonSuffix.length;
            out += `<span class="hl-key">${escapeHtml(token.slice(0, keyEnd))}</span>${escapeHtml(colonSuffix)}`;
        }
        else if (token.startsWith('"')) {
            const cls = token === '"[REDACTED]"' ? 'hl-redacted' : 'hl-string';
            out += `<span class="${cls}">${escapeHtml(token)}</span>`;
        }
        else if (token === 'true' || token === 'false') {
            out += `<span class="hl-boolean">${token}</span>`;
        }
        else if (token === 'null') {
            out += `<span class="hl-null">${token}</span>`;
        }
        else {
            out += `<span class="hl-number">${escapeHtml(token)}</span>`;
        }
        lastIndex = idx + token.length;
    }
    if (lastIndex < prettyJson.length) {
        out += escapeHtml(prettyJson.slice(lastIndex));
    }
    return out;
}
function tryFormatJson(raw) {
    try {
        const parsed = JSON.parse(raw);
        return JSON.stringify(parsed, null, 2);
    }
    catch {
        return null;
    }
}
function highlightQueryOrForm(raw) {
    return raw
        .split('\n')
        .map((line) => line
        .split('&')
        .map((pair) => {
        const eqIdx = pair.indexOf('=');
        if (eqIdx === -1)
            return escapeHtml(pair);
        const key = pair.slice(0, eqIdx);
        const val = pair.slice(eqIdx + 1);
        const cls = val === '[REDACTED]' ? 'hl-redacted' : 'hl-string';
        return `<span class="hl-key">${escapeHtml(key)}</span><span class="hl-punct">=</span><span class="${cls}">${escapeHtml(val)}</span>`;
    })
        .join('<span class="hl-punct">&amp;</span>'))
        .join('\n');
}
export function highlightPayload(raw) {
    if (!raw) {
        return '<span class="hl-empty">(empty)</span>';
    }
    const trimmed = raw.trim();
    const pretty = tryFormatJson(trimmed);
    if (pretty !== null) {
        return highlightJson(pretty);
    }
    // Handle NDJSON (e.g. GA4 batch payloads or multi-line JSON objects).
    const lines = trimmed.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length > 1) {
        const formattedLines = lines.map((line) => tryFormatJson(line.trim()));
        if (formattedLines.every((item) => item !== null)) {
            return formattedLines.map((item) => highlightJson(item)).join('\n');
        }
    }
    // Highlight URL-encoded query strings / form bodies (e.g. v=2&tid=G-...&en=page_view).
    if (/^[a-zA-Z0-9_.~%-]+=/.test(trimmed) && !trimmed.startsWith('<')) {
        return highlightQueryOrForm(raw);
    }
    return escapeHtml(raw);
}
