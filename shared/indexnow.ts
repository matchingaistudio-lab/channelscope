/**
 * IndexNow verification key + constants shared by the static site build,
 * the Worker site mirror and the IndexNow submission script.
 *
 * IndexNow keys are public verification tokens (not secrets): the search
 * engines fetch `${key}.txt` from the site origin to verify ownership.
 */
export const INDEXNOW_KEY = "channelscope2026indexnow";
export const INDEXNOW_KEY_FILE = `${INDEXNOW_KEY}.txt`;
export const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow";
