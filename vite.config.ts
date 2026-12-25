import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * A stylesheet in the page's head keeps the browser from drawing anything until it has arrived.
 * The built page downloads it just as early but leaves applying it to src/main.tsx, so the opening
 * screen written into index.html appears as soon as the page itself does.
 */
function drawOpeningScreenFirst(): Plugin {
  return {
    name: "tesplay-draw-opening-screen-first",
    apply: "build",
    transformIndexHtml: {
      order: "post",
      handler: html => html.replace(/<link rel="stylesheet"( crossorigin)? href="([^"]+)">/g, '<link rel="preload" as="style"$1 href="$2" data-app-styles>'),
    },
  };
}

/**
 * The Dolby decoder's file inside @mediabunny/ac3 is a CommonJS module that src/dolby-worker.ts imports
 * by its path. The build converts such files; the development server hands them out as they are.
 */
function dolbyDecoderAsModule(): Plugin {
  return {
    name: "tesplay-dolby-decoder-as-module",
    apply: "serve",
    transform: (code, id) => /@mediabunny\/ac3\/dist\/modules\/build\/ac3\.js/.test(id)
      ? code.replace(/^Object\.defineProperty\(exports.*$/m, "").replace("exports.default = Module", "export default Module") : null,
  };
}

export default defineConfig({
  plugins: [react(), drawOpeningScreenFirst(), dolbyDecoderAsModule()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:4174" },
  },
  build: {
    target: "es2020",
    rollupOptions: { output: { manualChunks(id) {
      // The shared CommonJS helper must not live in the MP3 decoder's chunk: the QR code library uses
      // it too, and would otherwise download the whole decoder on the sign-in screen.
      if (id.includes('commonjsHelpers')) return 'react';
      // React changes only when it is upgraded; in its own file it stays cached across app updates.
      if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
      if (/node_modules\/(mpg123-decoder|@wasm-audio-decoders|@eshaz|simple-yenc)\//.test(id)) return 'mpeg-audio-decoder';
      if (id.includes('/node_modules/mediabunny/')) return 'media-demux';
    } } },
  },
});
