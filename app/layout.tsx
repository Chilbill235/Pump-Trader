import type { Metadata, Viewport } from "next";
import "./globals.css";
import { Providers } from "@/components/Providers";
import { ScrollToTop } from "@/components/ScrollToTop";

export const metadata: Metadata = {
  title: {
    default: "Pump Trader — pump.fun trading terminal",
    template: "%s · Pump Trader",
  },
  description:
    "Local-first pump.fun trading terminal: fee-aware position sizing, live P&L, adaptive bot and a full risk stack. Not financial advice.",
  applicationName: "Pump Trader",
  manifest: "/manifest.json",
  appleWebApp: {
    capable: true,
    title: "Pump Trader",
    statusBarStyle: "black-translucent",
    startupImage: "/icons/icon-512.svg",
  },
  formatDetection: { telephone: false },
  keywords: [
    "pump.fun",
    "solana",
    "trading terminal",
    "memecoin",
    "sniper",
    "wallet",
  ],
  openGraph: {
    title: "Pump Trader — pump.fun trading terminal",
    description:
      "Fee-aware sizing, live P&L and an adaptive bot. Runs entirely in your browser.",
    siteName: "Pump Trader",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Pump Trader",
    description: "pump.fun trading terminal with a real risk stack.",
  },
  icons: {
    icon: [{ url: "/icons/favicon.svg", type: "image/svg+xml" }],
    apple: [{ url: "/icons/icon-192.svg", type: "image/svg+xml" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: [{ media: "(prefers-color-scheme: dark)", color: "#04050a" }],
  viewportFit: "cover",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <head>
        {/* The font stylesheet itself is imported from app/globals.css so it
            never blocks the build on a font fetch; the fallback stack is the
            system UI font, so a blocked request costs nothing. */}
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        <link rel="apple-touch-icon" href="/icons/icon-192.svg" />
        <meta name="color-scheme" content="dark" />
      </head>
      <body>
        <Providers>
          <ScrollToTop />
          {children}
        </Providers>
        <script
          dangerouslySetInnerHTML={{
            __html: `
              if ('serviceWorker' in navigator) {
                window.addEventListener('load', () => {
                  navigator.serviceWorker.register('/sw.js').catch(() => undefined);
                });
              }
            `,
          }}
        />
      </body>
    </html>
  );
}
