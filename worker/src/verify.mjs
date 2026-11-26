import { concat, encodeAbiParameters, keccak256, toHex, verifyTypedData } from "viem";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const REQUEST_TYPEHASH = keccak256(
  toHex(
    "Request(address borrower,address[] tokens,uint256[] amounts,uint96 principal,uint64 tenor,uint64 quoteDeadline,uint256 nonce)",
  ),
);
const QUOTE_TYPEHASH = keccak256(
  toHex("Quote(address lender,bytes32 requestHash,uint96 maxPrincipal,uint16 aprBps,uint16 takeBps,uint64 expiry)"),
);

const REQUEST_TYPES = {
  Request: [
    { name: "borrower", type: "address" },
    { name: "tokens", type: "address[]" },
    { name: "amounts", type: "uint256[]" },
    { name: "principal", type: "uint96" },
    { name: "tenor", type: "uint64" },
    { name: "quoteDeadline", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
};
const QUOTE_TYPES = {
  Quote: [
    { name: "lender", type: "address" },
    { name: "requestHash", type: "bytes32" },
    { name: "maxPrincipal", type: "uint96" },
    { name: "aprBps", type: "uint16" },
    { name: "takeBps", type: "uint16" },
    { name: "expiry", type: "uint64" },
  ],
};

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function isBytes32(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value);
}

function parseUint(value, field, max = 2n ** 256n - 1n) {
  let n;
  try {
    n = BigInt(String(value));
  } catch {
    throw new HttpError(400, `${field} must be an integer`);
  }
  if (n < 0n || n > max) throw new HttpError(400, `${field} out of range`);
  return n;
}

function finiteInt(value, min, max) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export function hashRequest(r) {
  const tokensHash = keccak256(concat(r.tokens.map((a) => toHex(BigInt(a), { size: 32 }))));
  const amountsHash = keccak256(concat(r.amounts.map((a) => toHex(BigInt(a), { size: 32 }))));
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint96" },
        { type: "uint64" },
        { type: "uint64" },
        { type: "uint256" },
      ],
      [
        REQUEST_TYPEHASH,
        r.borrower,
        tokensHash,
        amountsHash,
        BigInt(r.principal),
        BigInt(r.tenor),
        BigInt(r.quoteDeadline),
        BigInt(r.nonce),
      ],
    ),
  );
}

export function gavelDomain(config) {
  return { name: "Gavel", version: "1", chainId: config.chainId, verifyingContract: config.gavel };
}

export async function verifyRelayRequest(body, config) {
  const r = body.request;
  if (!r || !isAddress(r.borrower)) throw new HttpError(400, "request.borrower required");
  if (
    !Array.isArray(r.tokens) ||
    !Array.isArray(r.amounts) ||
    r.tokens.length === 0 ||
    r.tokens.length !== r.amounts.length ||
    r.tokens.length > 20
  ) {
    throw new HttpError(400, "request tokens/amounts invalid");
  }

  const tokens = r.tokens.map((t) => {
    if (!isAddress(t)) throw new HttpError(400, "request token address invalid");
    return t;
  });
  const amounts = r.amounts.map((a, i) => {
    const n = parseUint(a, `amounts[${i}]`);
    if (n === 0n) throw new HttpError(400, "request amount must be positive");
    return n;
  });
  const principal = parseUint(r.principal, "principal", 2n ** 96n - 1n);
  const tenor = parseUint(r.tenor, "tenor", 2n ** 64n - 1n);
  const quoteDeadline = parseUint(r.quoteDeadline, "quoteDeadline", 2n ** 64n - 1n);
  const nonce = parseUint(r.nonce, "nonce");
  if (principal === 0n || tenor === 0n) throw new HttpError(400, "request principal/tenor required");
  if (quoteDeadline <= BigInt(Math.floor(Date.now() / 1000))) {
    throw new HttpError(400, "request quote deadline has passed");
  }

  const req = { borrower: r.borrower, tokens, amounts, principal, tenor, quoteDeadline, nonce };
  const computed = hashRequest(req);
  if (!isBytes32(body.requestHash) || body.requestHash.toLowerCase() !== computed.toLowerCase()) {
    throw new HttpError(400, "requestHash does not match the signed request");
  }

  const ok = await verifyTypedData({
    address: r.borrower,
    domain: gavelDomain(config),
    types: REQUEST_TYPES,
    primaryType: "Request",
    message: req,
    signature: body.borrowerSig,
  });
  if (!ok) throw new HttpError(400, "invalid borrower signature");

  const trusted = new Map(config.tokens.map((t) => [t.addr.toLowerCase(), t]));
  const symbols = [];
  const feeds = {};
  for (const token of tokens) {
    const meta = trusted.get(token.toLowerCase());
    if (!meta) throw new HttpError(400, `unknown collateral token ${token}`);
    symbols.push(meta.sym);
    feeds[meta.sym] = meta.feed;
  }

  return {
    requestHash: computed,
    request: {
      borrower: r.borrower,
      tokens,
      amounts: amounts.map(String),
      principal: principal.toString(),
      tenor: Number(tenor),
      quoteDeadline: Number(quoteDeadline),
      nonce: Number(nonce),
      symbols,
      feeds,
    },
    borrowerSig: body.borrowerSig,
  };
}

export async function verifyRelayQuote(body, open, config) {
  const q = body.quote;
  if (!q || !isAddress(q.lender)) throw new HttpError(400, "quote.lender required");
  if (!isBytes32(q.requestHash)) throw new HttpError(400, "quote.requestHash required");
  if (!open.requestHash || q.requestHash.toLowerCase() !== String(open.requestHash).toLowerCase()) {
    throw new HttpError(409, "quote is for a different request");
  }

  const maxPrincipal = parseUint(q.maxPrincipal, "quote.maxPrincipal", 2n ** 96n - 1n);
  const aprBps = finiteInt(q.aprBps, 1, 100_000);
  const takeBps = finiteInt(q.takeBps, 1, 10_000);
  const expiry = parseUint(q.expiry, "quote.expiry", 2n ** 64n - 1n);
  if (maxPrincipal === 0n || aprBps === null || takeBps === null) {
    throw new HttpError(400, "quote fields invalid");
  }
  if (expiry <= BigInt(Math.floor(Date.now() / 1000))) throw new HttpError(400, "quote is already expired");

  const quote = { lender: q.lender, requestHash: q.requestHash, maxPrincipal, aprBps, takeBps, expiry };
  const ok = await verifyTypedData({
    address: q.lender,
    domain: gavelDomain(config),
    types: QUOTE_TYPES,
    primaryType: "Quote",
    message: quote,
    signature: body.signature,
  });
  if (!ok) throw new HttpError(400, "invalid lender signature");

  const pricing =
    body.pricing && typeof body.pricing === "object"
      ? {
          apr: Number.isFinite(Number(body.pricing.apr)) ? Number(body.pricing.apr) : null,
          ltv: Number.isFinite(Number(body.pricing.ltv)) ? Number(body.pricing.ltv) : null,
          basket: Number.isFinite(Number(body.pricing.basket)) ? Number(body.pricing.basket) : null,
        }
      : null;

  return {
    quote: {
      lender: quote.lender,
      requestHash: quote.requestHash,
      maxPrincipal: maxPrincipal.toString(),
      aprBps,
      takeBps,
      expiry: Number(expiry),
    },
    signature: body.signature,
    pricing,
  };
}
