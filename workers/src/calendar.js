/**
 * 구글 캘린더 일정 — 정해 둔 캘린더 '하나' 만 읽습니다.
 *
 * 캘린더의 '비공개 주소(iCal)' 를 Secret(CAL_ICS)에 넣어 둡니다. 이 주소는 그 캘린더 하나만,
 * 읽기만 할 수 있습니다. 계정의 기본 캘린더 주소를 실수로 넣으면 개인 일정이 모두
 * 드러나므로, 따로 만든 캘린더(…@group.calendar.google.com)가 아니면 받지 않습니다.
 *
 * 화면 주소가 공개라 Origin 만으로는 일정을 지킬 수 없습니다(누구나 흉내 낼 수 있습니다).
 * 그래서 기기마다 만든 연결 코드로 가리고, 등록한 화면에만 내줍니다.
 * CAL_KEYS 에는 코드가 아니라 코드의 지문(SHA-256)을 적습니다. 지문으로는 코드를 되찾을 수 없어,
 * 기록이나 설정을 누가 보더라도 일정은 열리지 않습니다.
 */
import ICAL from "./vendor/ical.min.js";

const DAY = 864e5, KST = 9 * 3600e3;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** 연결 코드 확인 — 등록된 화면이면 { ok: true }, 아니면 등록에 쓸 지문을 함께 돌려줍니다 */
export async function calendarAuth(request, env) {
  const key = (request.headers.get("X-Calendar-Key") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (key.length !== 16) return { ok: false };
  const sum = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const print = [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const ok = (env.CAL_KEYS || "").split(",").some((k) => k.trim().toLowerCase() === print);
  return { ok, print };
}

export function icsUrlOk(url) {
  return /^https:\/\/calendar\.google\.com\/calendar\/ical\/[^/]+(@|%40)group\.calendar\.google\.com\/private-[^/]+\/basic\.ics$/i
    .test((url || "").trim());
}

/** 한 건을 화면이 쓰는 모양으로. s·e 는 한국 날짜이고 e 는 그날을 포함합니다. */
function shape(title, start, end) {
  const t = (title || "").trim() || "(제목 없음)";
  if (start.isDate) {
    const s = Date.UTC(start.year, start.month - 1, start.day);
    // 종일 일정의 끝은 '다음 날' 로 적혀 옵니다 (24~26일이면 27일)
    const e = Math.max(s, Date.UTC(end.year, end.month - 1, end.day) - DAY);
    return { s: isoDay(s), e: isoDay(e), t };
  }
  const s = start.toUnixTime() * 1000 + KST;
  // 자정에 끝나는 일정이 다음 날까지 이어진 것으로 보이지 않게 1초를 뺍니다
  const e = Math.max(s, end.toUnixTime() * 1000 + KST - 1000);
  return { s: isoDay(s), e: isoDay(e), h: new Date(s).toISOString().slice(11, 16), t };
}

/** iCal 글 → [{ s, e, h?, t }]. from·to 는 'YYYY-MM-DD' (둘 다 포함) */
export function parseCalendar(text, from, to) {
  const root = new ICAL.Component(ICAL.parse(text));
  const zones = {};
  for (const z of root.getAllSubcomponents("vtimezone")) {
    const tz = new ICAL.Timezone(z);
    zones[tz.tzid] = tz;
  }
  // 시간대 이름만 붙고 정의가 연결되지 않은 시각에 정의를 이어 줍니다
  const fix = (time, prop) => {
    const id = prop && prop.getParameter("tzid");
    if (time && !time.isDate && id && zones[id]) time.zone = zones[id];
    return time;
  };

  const groups = {};
  for (const c of root.getAllSubcomponents("vevent")) {
    (groups[c.getFirstPropertyValue("uid")] ||= []).push(c);
  }

  const out = [];
  const add = (title, a, b) => {
    const x = shape(title, a, b);
    if (x.e >= from && x.s <= to) out.push(x);
  };
  const limit = Date.parse(to) / 1000 + 2 * 86400;

  for (const list of Object.values(groups)) {
    // 반복 중 하루만 고치거나 지운 것은 따로 적혀 옵니다. 원래 날짜는 건너뛰고 고친 것을 씁니다.
    const moved = new Set();
    for (const c of list) {
      const rid = c.getFirstProperty("recurrence-id");
      if (rid) moved.add(fix(rid.getFirstValue(), rid).toUnixTime());
    }
    for (const c of list) {
      if (c.getFirstPropertyValue("status") === "CANCELLED") continue;
      const ev = new ICAL.Event(c, { strictExceptions: true, exceptions: [] });
      if (!ev.startDate) continue;
      fix(ev.startDate, c.getFirstProperty("dtstart"));
      const end = fix(ev.endDate, c.getFirstProperty("dtend"));
      if (!ev.isRecurring() || c.hasProperty("recurrence-id")) {
        add(ev.summary, ev.startDate, end);
        continue;
      }
      const len = end.subtractDateTz(ev.startDate);
      const it = ev.iterator();
      for (let n = 0, at; n < 10000 && (at = it.next()); n++) {
        if (at.toUnixTime() > limit) break;
        if (moved.has(at.toUnixTime())) continue;
        const fin = at.clone();
        fin.addDuration(len);
        add(ev.summary, at, fin);
      }
    }
  }
  // 이어지는 일정을 먼저, 그다음 시각 순서로
  return out.sort((a, b) => a.s.localeCompare(b.s) || b.e.localeCompare(a.e)
    || (a.h || "").localeCompare(b.h || "") || a.t.localeCompare(b.t));
}

/** 지난 석 달부터 여덟 달 뒤까지 — 화면이 넘겨 볼 수 있는 범위(CAL_BACK·CAL_FWD)와 같습니다 */
export async function getCalendar(env) {
  if (!icsUrlOk(env.CAL_ICS)) throw new Error("CAL_ICS 가 따로 만든 캘린더의 비공개 주소가 아닙니다");
  const res = await fetch(env.CAL_ICS.trim(), { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`캘린더 응답 ${res.status}`);
  const now = new Date(Date.now() + KST);
  const y = now.getUTCFullYear(), m = now.getUTCMonth();
  return {
    events: parseCalendar(await res.text(),
      isoDay(Date.UTC(y, m - 3, 1)), isoDay(Date.UTC(y, m + 9, 7))),
    at: now.toISOString().slice(0, 16).replace("T", " "),
  };
}
