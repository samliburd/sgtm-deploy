export const PLATFORM_LABELS = {
    ga4: 'GA4',
    'google-ads': 'Google Ads',
    'meta-capi': 'Meta CAPI',
    'tiktok-capi': 'TikTok CAPI',
    'snapchat-capi': 'Snapchat CAPI',
    'pinterest-capi': 'Pinterest CAPI',
    'linkedin-capi': 'LinkedIn CAPI',
    other: 'Other',
};
const SAFE_SERVER_RE = /^[a-zA-Z0-9._-]+$/;
export function parseServerFilter(value) {
    if (!value || value === 'all')
        return 'all';
    return SAFE_SERVER_RE.test(value) ? value : 'all';
}
export function parseDirectionFilter(value) {
    if (value === 'incoming' || value === 'outgoing')
        return value;
    return 'all';
}
export function parsePlatformFilter(value) {
    if (value !== null && value in PLATFORM_LABELS) {
        return value;
    }
    return 'all';
}
export function parseStatusFilter(value) {
    if (value === '2xx' || value === '4xx' || value === '5xx')
        return value;
    return 'all';
}
export function parseTimeRangePreset(value) {
    if (value === '15m' || value === '1h' || value === '24h')
        return value;
    return 'all';
}
export function parsePositiveInt(value, fallback, max = 1000) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1)
        return fallback;
    return Math.min(Math.floor(parsed), max);
}
export function parseNonNegativeInt(value, fallback = 0) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0)
        return fallback;
    return Math.floor(parsed);
}
