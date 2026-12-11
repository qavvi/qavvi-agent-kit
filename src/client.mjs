export function createClient({ baseUrl = process.env.QAVVI_URL || 'https://qavvi.xyz', fetchImpl = fetch } = {}) {
  const base = new URL(baseUrl);
  if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) {
    throw new Error('Use an HTTPS gateway URL, or HTTP localhost for development.');
  }
  async function request(path, body, paymentSignature) {
    const response = await fetchImpl(new URL(path, base), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      signal: AbortSignal.timeout(45000),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...(paymentSignature ? { 'payment-signature': paymentSignature } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.headers.get('content-type')?.includes('json')) {
      throw new Error(`Gateway returned HTTP ${response.status} without JSON. Check QAVVI_URL and API deployment.`);
    }
    const data = await response.json();
    if (response.status === 402) return { paymentRequired: true, status: 402, challenge: response.headers.get('payment-required'), data, automaticallyPaid: false };
    const reviewErrors = { REVIEW_USED: 'This review was already used. Check the outcome before preparing another.', REVIEW_REVOKED: 'This review was cancelled.', PAYMENT_USED: 'This signed payment was already submitted. Check its outcome.', PAYMENT_CHANGED: 'Payment terms differ from the review.', CHECKOUT_AUTHORIZATION_REQUIRED: 'Authorize this exact request and payment in your wallet.', PAYMENT_SIGNER_CHANGED: 'Payment signer does not match checkout authorization.', REVIEW_REQUIRED: 'Prepare and approve a request first.', REVIEW_CHANGED: 'Request or service details changed. Prepare a new review.', REVIEW_EXPIRED: 'Request review expired. Prepare a new review.', REVIEW_INVALID: 'Invalid request review. Prepare a new review.', REVIEW_UNAVAILABLE: 'Request review is temporarily unavailable.' };
    if (!response.ok && Object.hasOwn(reviewErrors, data?.code)) throw new Error(reviewErrors[data.code]);
    if (!response.ok) throw new Error(`Gateway request failed (HTTP ${response.status}).`);
    return data;
  }
  const idPath = id => {
    if (typeof id !== 'string' || !id.trim()) throw new Error('A service ID is required.');
    return `/api/v1/services/${encodeURIComponent(id)}`;
  };
  return {
    providerIdentity: id => request(`${idPath(id)}/provider-identity`),
    protectedCall: (review,{approved,requestProof,paymentSignature,checkoutAuthorization}={}) => {
      if(approved!==true || review?.protection?.mode!=='required' || !requestProof)throw new Error('A protected review, signature and explicit approval are required.');
      return request(`${idPath(review.serviceId)}/call`,{input:review.input,method:review.method,reviewToken:review.reviewToken,protection:review.protection,approved,requestProof,...(checkoutAuthorization?{checkoutAuthorization}:{})},paymentSignature);
    },
    search: (query = '', scope = 'callable') => request(`/api/v1/services?q=${encodeURIComponent(query)}${scope === 'all' ? '&scope=all' : ''}`),
    inspect: id => request(idPath(id)),
    quote: id => request(`${idPath(id)}/quote`),
    prepare: (id, input, method, protection) => request(`${idPath(id)}/prepare`, { input, ...(method ? { method } : {}), ...(protection ? {protection} : {}) }),
    call: (id, input, method = 'POST', { reviewToken, approved = false } = {}) => {
      if (!reviewToken || approved !== true) throw new Error('Prepare and explicitly approve this request before execution.');
      if (!['GET', 'POST'].includes(method)) throw new Error('Unsupported method.');
      return request(`${idPath(id)}/call`, { input, method, reviewToken, approved });
    },
    revoke: reviewToken => {
      if (!reviewToken) throw new Error('A review token is required.');
      return request('/api/v1/reviews/revoke', { reviewToken });
    },
    reviewStatus: reviewToken => {
      if (!reviewToken) throw new Error('A review token is required.');
      return request('/api/v1/reviews/status', { reviewToken });
    },
    pay: (review, { approved = false, paymentSignature, checkoutAuthorization } = {}) => {
      if (approved !== true || !review?.singleUse || !review.payment || !review.reviewToken || !paymentSignature || !checkoutAuthorization?.wallet || !checkoutAuthorization?.signature) throw new Error('Review the payment, obtain both wallet signatures, and explicitly approve submission.');
      if (!Number.isFinite(Date.parse(review.expiresAt)) || Date.parse(review.expiresAt) <= Date.now()) throw new Error('Payment review expired.');
      return request(`${idPath(review.serviceId)}/call`, { input: review.input, method: review.method, reviewToken: review.reviewToken, approved, checkoutAuthorization }, paymentSignature);
    },
  };
}
