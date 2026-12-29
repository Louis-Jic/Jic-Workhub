// 台灣時間，僅限 2027 年試行。與行事曆或報表目前選取的月份無關。
const january = Date.parse("2027-01-01T00:00:00+08:00");
const february = Date.parse("2027-02-01T00:00:00+08:00");
const march = Date.parse("2027-03-01T00:00:00+08:00");

export function sheepSeasonAt(now) {
  if (now >= january && now < february) return "january";
  if (now >= february && now < march) return "february";
  return "";
}

export function nextSheepChange(now) {
  return [january, february, march].find(time => time > now) ?? null;
}

function addDecorations(area) {
  const observer = typeof IntersectionObserver === "function"
    ? new IntersectionObserver(entries => {
      for (const entry of entries) {
        entry.target.classList.toggle("in-view", entry.isIntersecting);
      }
    })
    : null;

  // 欄內空位和單欄頁尾由 CSS 擇一顯示，不量測表單或監聽捲動。
  const pictures = [area, ...area.querySelectorAll("[data-sheep-space]")].map(slot => {
    const art = document.createElement("div");
    art.className = "sheep-art";
    art.setAttribute("aria-hidden", "true");
    art.innerHTML = '<i></i><i></i><i></i><i></i><i></i><i></i>';
    slot.append(art);
    observer?.observe(art);
    return art;
  });

  return () => {
    observer?.disconnect();
    for (const art of pictures) art.remove();
  };
}

export function mountSheepSeason() {
  const area = document.querySelector(".page-wrap");
  if (!area || Date.now() >= march) return;
  let removeDecorations;
  let timer;

  function update() {
    clearTimeout(timer);
    const now = Date.now();
    const season = sheepSeasonAt(now);
    if (season) {
      if (area.dataset.sheepSeason !== season) area.dataset.sheepSeason = season;
      removeDecorations ??= addDecorations(area);
    } else if (removeDecorations) {
      removeDecorations();
      removeDecorations = null;
      delete area.dataset.sheepSeason;
    }

    const next = nextSheepChange(now);
    if (next === null) {
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    } else {
      // 跨月可能超過瀏覽器單次計時上限，分段等待，不輪詢日期。
      timer = setTimeout(update, Math.min(next - now, 2_147_483_647));
    }
  }

  document.addEventListener("visibilitychange", update);
  window.addEventListener("pageshow", update);
  update();
}
