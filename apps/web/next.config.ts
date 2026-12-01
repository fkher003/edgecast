import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: {
    // Allow direct TypeScript imports from `packages/contracts/ws-protocol.ts`
    externalDir: true,
  },
};

export default nextConfig;
