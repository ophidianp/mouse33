// Runs before first paint (external file: the CSP allows no inline scripts).
try {
  const t = localStorage.getItem("m33-theme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch (e) {}
if (matchMedia("(prefers-reduced-motion: reduce)").matches) document.documentElement.classList.remove("preload");
