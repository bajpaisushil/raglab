/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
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
