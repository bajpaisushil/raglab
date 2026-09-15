
/**
 * Content-Security-Policy.
 *
 * RAGLab's privacy claim is testable offline for the local providers — pull the
 * cable and it still works — but that proof is unavailable precisely when a
 * credential is in play, because using a key requires the network. This is the
 * substitute: rather than asking anyone to trust that the page does not
 * exfiltrate a key or a document, `connect-src` makes the *browser* refuse any
 * request to an origin not listed here, and log a violation if one is attempted.
 *
 * Vendor calls are made server-side through /api/providers/*, so the page has no
 * legitimate reason to reach Anthropic, OpenAI, Google or Pinecone directly, and
 * this policy does not let it. The one external origin is the Hugging Face CDN,
 * needed to download on-device model weights — a GET for public files that
 * carries no document text and no credential.
 *
 * Verify it in DevTools → Network: every request is same-origin except those
 * weight downloads. Anything else would appear in the console as a CSP
 * violation rather than succeeding quietly.
 */
const HF_MODEL_ORIGINS = [
  'https://huggingface.co',
  'https://cdn-lfs.hf.co',
  'https://cdn-lfs-us-1.hf.co',
  'https://us.aws.cdn.hf.co',
  'https://transfer.xethub.hf.co',
];

const isDev = process.env.NODE_ENV !== 'production';

const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  // 'wasm-unsafe-eval' is what lets transformers.js run on-device models; dev
  // additionally needs 'unsafe-eval' for hot reload, which production does not.
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isDev ? " 'unsafe-eval'" : ''}`,
  // Tailwind injects styles; no external stylesheet origin is permitted.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // The whole point: where the page may send data.
  `connect-src 'self' ${HF_MODEL_ORIGINS.join(' ')}${isDev ? ' ws: http://localhost:*' : ''}`,
  // transformers.js runs inference off the main thread.
  "worker-src 'self' blob:",
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Frame-Options', value: 'DENY' },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  // Keep serverless bundles lean; heavy parsers are dynamically imported.
  // transformers.js resolves onnxruntime-node on the server; bundling it there
  // breaks the native binding. The browser still gets dist/transformers.web.js.
  serverExternalPackages: ['unpdf', 'mammoth', '@huggingface/transformers'],
  /**
   * `unpdf` builds a require() path at runtime, which webpack reports as a
   * critical dependency on every rebuild. The warning is accurate about the
   * pattern and irrelevant here — it is inside a third-party package, PDF
   * parsing works, and there is nothing to fix on our side. Silenced so real
   * warnings stay visible in the dev log.
   */
  webpack: (config) => {
    config.ignoreWarnings = [
      ...(config.ignoreWarnings ?? []),
      { module: /node_modules\/unpdf/, message: /Critical dependency/ },
    ];
    return config;
  },
  experimental: {
    // Upload route bodies are capped in code (see src/server/limits.ts) as well.
  },
};
export default nextConfig;
