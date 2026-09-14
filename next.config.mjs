/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Keep serverless bundles lean; heavy parsers are dynamically imported.
  serverExternalPackages: ['unpdf', 'mammoth'],
  experimental: {
    // Upload route bodies are capped in code (see src/server/limits.ts) as well.
  },
};
export default nextConfig;
