import type { NextConfig } from "next";

// Fecha del build, fijada UNA vez: next build evalúa este archivo en varios procesos
// (server, cliente) y con un new Date() suelto cada bundle quedaba con otra hora, así
// que el panel siempre creía estar desactualizado. Se guarda en process.env para que
// los workers la hereden; el Dockerfile además la pasa armada desde afuera.
process.env.BUILD_TIME ||= new Date().toISOString();

const nextConfig: NextConfig = {
  // Permite un segundo dev/build en otra carpeta sin pisar el .next del dev server principal.
  distDir: process.env.NEXT_DIST_DIR || ".next",
  output: "standalone", // build para Docker/Node server (ya no export estático: la web ahora tiene backend)
  // Se inyecta en el build (también en el bundle del navegador, el Footer se usa en
  // componentes cliente). En la VPS la setea scripts/deploy.sh en el .env.
  env: {
    APP_VERSION: process.env.APP_VERSION ?? "",
    // Fecha del build: el panel la compara con la del servidor (/api/version) para
    // saber si la pestaña quedó con una versión vieja, aunque no se haya cambiado el número.
    BUILD_TIME: process.env.BUILD_TIME,
  },
  images: {
    unoptimized: true,
    domains: [
      "source.unsplash.com",
      "images.unsplash.com",
      "ext.same-assets.com",
      "ugc.same-assets.com",
    ],
    remotePatterns: [
      { protocol: "https", hostname: "source.unsplash.com", pathname: "/**" },
      { protocol: "https", hostname: "images.unsplash.com", pathname: "/**" },
      { protocol: "https", hostname: "ext.same-assets.com", pathname: "/**" },
      { protocol: "https", hostname: "ugc.same-assets.com", pathname: "/**" },
    ],
  },
  experimental: {
    // El middleware (src/middleware.ts) pasa por las APIs del panel y Next le pone un tope de
    // 10 MB al body: los archivos que se adjuntan en la bandeja pueden pesar hasta 100 MB.
    middlewareClientMaxBodySize: "110mb",
  },
  // si algún día lo ponés en subcarpeta:
  // basePath: "/digibot",
};

export default nextConfig;
