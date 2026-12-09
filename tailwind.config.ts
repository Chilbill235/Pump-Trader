import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{js,ts,jsx,tsx}", "./components/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#04050a",
          900: "#0a0d15",
          850: "#0e121c",
          800: "#131824",
          750: "#171d2b",
          700: "#1d2434",
          600: "#273044",
        },
        line: {
          DEFAULT: "#232b3d",
          soft: "#161c29",
        },
        neon: {
          DEFAULT: "#3dff9a",
          soft: "rgba(61,255,154,0.12)",
          glow: "rgba(61,255,154,0.45)",
        },
        danger: "#ff5470",
        warn: "#ffc45c",
        info: "#4cc9ff",
        iris: "#a78bfa",
        mute: "#8f98ad",
        "mute-2": "#6a7286",
      },
      fontFamily: {
        sans: [
          "IBM Plex Sans",
          "ui-sans-serif",
          "system-ui",
          "-apple-system",
          "Segoe UI",
          "sans-serif",
        ],
        mono: [
          "IBM Plex Mono",
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "monospace",
        ],
      },
      borderRadius: {
        card: "1rem",
        pill: "999px",
      },
      boxShadow: {
        neon: "0 0 0 1px rgba(61,255,154,0.32), 0 0 28px rgba(61,255,154,0.32)",
        "neon-sm": "0 0 0 1px rgba(61,255,154,0.24), 0 0 14px rgba(61,255,154,0.26)",
        card: "0 1px 0 rgba(255,255,255,0.035) inset, 0 18px 40px -24px rgba(0,0,0,0.9)",
        "card-hover":
          "0 1px 0 rgba(255,255,255,0.06) inset, 0 26px 60px -30px rgba(0,0,0,1), 0 0 0 1px rgba(61,255,154,0.18)",
        lift: "0 24px 50px -32px rgba(0,0,0,0.95)",
      },
      backgroundImage: {
        "grid-fade":
          "linear-gradient(rgba(61,255,154,0.045) 1px, transparent 1px), linear-gradient(90deg, rgba(61,255,154,0.045) 1px, transparent 1px)",
        "sheen":
          "linear-gradient(100deg, transparent 20%, rgba(255,255,255,0.22) 45%, transparent 70%)",
      },
      backgroundSize: {
        grid: "44px 44px",
      },
      keyframes: {
        "fade-up": {
          from: { opacity: "0", transform: "translateY(8px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        sheen: {
          "0%": { transform: "translateX(-120%)" },
          "100%": { transform: "translateX(220%)" },
        },
        float: {
          "0%, 100%": { transform: "translateY(0)" },
          "50%": { transform: "translateY(-6px)" },
        },
      },
      animation: {
        "fade-up": "fade-up 0.35s cubic-bezier(0.2,0.8,0.2,1) both",
        sheen: "sheen 2.8s ease-in-out infinite",
        float: "float 6s ease-in-out infinite",
      },
      transitionTimingFunction: {
        snap: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      },
    },
  },
  plugins: [],
};
export default config;
