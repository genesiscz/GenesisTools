/** Who may pay for a request to the ai-proxy. The proxy reads it where it picks the account, so nothing changes between. */
export const PROXY_ACCESS_HEADER = "x-ai-proxy-access";
/** The code of the refusal, when the route ends at an account that costs money for each call. */
export const METERED_REFUSED = "metered_not_allowed";
