// Only the English templates include operational details such as error
// messages. Keep translations independent of platform and user input.
const german = {
  preflight: ["Git-Prüfung fehlgeschlagen", "Die Veröffentlichung kann nicht starten. Prüfe den Zugriff auf das Repository.", "rotating_light"],
  invalid: ["Geplanter Beitrag ungültig", "Der Beitrag bleibt unveröffentlicht. Prüfe ihn mit postkasten validate.", "warning"],
  intent: ["Veröffentlichung ungeklärt", "Der Versand wartet auf Klärung. Prüfe die Plattform und berichtige den Status.", "rotating_light"],
  skipped: ["Beitrag übersprungen", "Das Zeitfenster ist abgelaufen. Plane den Beitrag neu.", "hourglass"],
  failedState: ["Fehlerstatus nicht gespeichert", "Die Veröffentlichung ist fehlgeschlagen. Prüfe das Protokoll und trage den Status nach.", "rotating_light"],
  failed: ["Veröffentlichung fehlgeschlagen", "Ein weiterer Versuch ist vorgesehen. Prüfe die Fehlerursache.", "rotating_light"],
  exhausted: ["Versandversuche ausgeschöpft", "Der Beitrag bleibt unveröffentlicht. Behebe den Fehler und plane ihn neu.", "rotating_light"],
  xLogin: ["Zugriff auf X fehlgeschlagen", "Der Beitrag kann nicht erscheinen. Prüfe den Kontozugriff.", "lock"],
  verification: ["Kontoprüfung fehlgeschlagen", "Der Beitrag wartet. Prüfe die Zuordnung des Kontos.", "lock"],
  mismatch: ["Falsches Konto ausgewählt", "Die Einrichtung wurde abgebrochen. Prüfe die Kontozuordnung.", "lock"],
  push: ["Status nicht gespeichert", "Die Veröffentlichung ist blockiert. Prüfe die Schreibrechte.", "rotating_light"],
  unknown: ["Ergebnis der Veröffentlichung unklar", "Der Beitrag könnte bereits online sein. Prüfe die Plattform vor einem neuen Versuch.", "rotating_light"],
  publishedState: ["Veröffentlichung nicht protokolliert", "Der Beitrag ist online. Trage den Status nach, um Doppelversand zu vermeiden.", "rotating_light"],
  published: ["Beitrag veröffentlicht", "Der Beitrag ist online.", "mailbox_with_mail"],
  doctor: ["Kontoprüfung meldet Probleme", "Geplante Beiträge sind gefährdet. Prüfe die Diagnosen.", "lock"],
  expiry: ["LinkedIn-Zugang läuft bald ab", "Erneuere die Anmeldung für geplante Beiträge.", "lock"],
};

export function notification(config, event, english, expiryDate) {
  const project = config.notificationProject ?? "postkasten";
  const prefix = project + ": ";
  const title = text => Array.from(prefix + text).slice(0, 60).join("");
  if (config.notificationLanguage !== "de") {
    return { ...english, title: title(english.title) };
  }
  const [subject, text, tag] = german[event];
  const message = event === "expiry" ? `Der Zugang endet am ${expiryDate}. ${text}` : text;
  const result = { title: title(subject), message, priority: "high", tags: [tag] };
  if (event === "published" && english.click) result.click = english.click;
  return result;
}

// Opt in explicitly: a CI job URL can reveal a private repository name.
export function jobLink(value) {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || !/\/-\/jobs\/\d+$/.test(url.pathname)) return undefined;
  return url.origin + url.pathname;
}
