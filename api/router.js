// Vercel function: every /api/* call is rewritten here (see vercel.json),
// with the original path passed in ?__path=.
import { handle } from './_lib/app.js';

async function entry(request) {
  const url = new URL(request.url);
  const original = url.searchParams.get('__path');
  url.searchParams.delete('__path');
  const path = original != null ? `/api/${original}` : url.pathname;
  // Rebuild the request so handlers see the original path and query
  const forwarded = new Request(new URL(path + url.search, url.origin), request);
  return handle(forwarded, path);
}

export const GET = entry;
export const POST = entry;
export const DELETE = entry;
