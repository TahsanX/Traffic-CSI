/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // three is shipped as ESM; Next handles it natively, but transpiling keeps
  // the addons path working if any are added later.
  transpilePackages: ['three'],
};

export default nextConfig;
