/** @type {import('next').NextConfig} */
// Static export for GitHub Pages when CUBECAT_PAGES=1:
//   CUBECAT_PAGES=1 npm run build   →  out/ served under /cubecat/
const pages = process.env.CUBECAT_PAGES === "1";

const nextConfig = pages
  ? {
      output: "export",
      basePath: "/cubecat",
      assetPrefix: "/cubecat/",
      images: { unoptimized: true },
      trailingSlash: true,
    }
  : {};

export default nextConfig;
