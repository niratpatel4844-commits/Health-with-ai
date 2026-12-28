// The languages the answer can be asked for in. The page itself is always in English.
// To add one, add its name and voice code here.
window.LANGS = {
  en: { name: "English", tts: "en-IN" },
  hi: { name: "हिन्दी", tts: "hi-IN" },
  zh: { name: "中文", tts: "zh-CN" }
};
// Every word the page shows. Hindi, Chinese and other page translations are kept in health-with-ai-backups/.
window.TEXT = {
  g: "Hello! Upload your health report as a PDF and I will explain it to you out loud.",
  r: "Getting your answer",
  pg: "Reading page",
  pv: "Preparing clear audio",
  n: "This helps you understand a report. It does not replace your doctor.",
  v: "The voice could not start on this device, so please read the explanation here.",
  ae: "The answer did not come. Please try again.",
  na: "The API address is not set yet. Add it in api.js.",
  go: "Start",
  c: "Report explanation language",
  dz: "Drag and drop your PDF, or",
  cf: "Choose file",
  po: "PDF only",
  np: "Only PDF files work here. Please choose a PDF.",
  pk: "Choose the language for your report explanation",
  pn: "Your report will be explained and read aloud in this language. The page stays in English.",
  ein: "Explained in",
  st: ["Speaking","Paused","Finished"],
  pa: "Pause",
  cn: "Continue",
  ml: "Reading mode",
  m1: "Page by Page",
  m2: "Full PDF",
  wt: "This generally takes 1–2 minutes, depends on PDF size",
  p1: "Reading PDF pages",
  p2: "Doctor is analyzing report",
  p3: "Creating clear voice",
};
