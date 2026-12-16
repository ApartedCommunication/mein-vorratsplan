# Shop-Backend (Dropshipping)

Eigener Shop-Server für Mein Vorratsplan. Er liefert die Seite aus und kümmert sich um Preise, Kasse, Bestellungen,
die Aufteilung auf Lieferanten und die Verwaltung unter `/admin`.

Es gibt keine Zusatzpakete. Gebraucht wird nur Node.js ab Version 22.13, weil die Datenbank (SQLite) dort eingebaut ist.

## Starten

```bash
cd server
cp .env.example .env      # ADMIN_PASSWORD und SESSION_SECRET eintragen
npm run dev               # Testbetrieb: Zahlungen werden nur simuliert
```

Danach ist der Shop unter http://localhost:8787 erreichbar und die Verwaltung unter http://localhost:8787/admin.
Mit `npm test` laufen die Tests.

Beim ersten Start werden die 68 Produkte aus `index.html` in die Datenbank übernommen. Einkaufspreise
(60 % vom Netto-VK), Artikelnummern und Bestände sind dabei **Platzhalter**. Sie werden ersetzt, sobald
echte Lieferanten-Daten importiert sind.

## So läuft eine Bestellung

1. **Kasse:** Der Browser schickt nur Artikel und Mengen. Preise, Paketrabatt (5 %, ab 3 Positionen) und
   Versand rechnet der Server selbst.
2. **Zahlung:** PayPal, Klarna, Karte und SEPA laufen über Stripe Checkout. Bei Vorkasse bestätigst du den
   Geldeingang in der Verwaltung.
3. **Aufteilen:** Nach der Zahlung bekommt jede Position ihren Lieferanten: den Hauptlieferanten (Priorität 1)
   oder, wenn dessen Bestand nicht reicht, den Ersatzlieferanten. Pro Lieferant entsteht ein **Lieferauftrag**.
4. **Lieferauftrag senden:** In der Verwaltung mit einem Klick, oder automatisch mit `AUTO_SEND_SUPPLIER_ORDERS=1`.
   Der Lieferant bekommt eine Mail mit Lieferadresse und einer CSV-Datei. Versand neutral, Absender Mein Vorratsplan.
5. **Versand:** Die Sendungsnummer trägst du ein, oder der Lieferant meldet sie. Die Kundin bekommt pro Paket eine Mail.
   Sind alle Pakete unterwegs, steht die Bestellung auf „Versendet“.

## Datenmodell

| Tabelle | Inhalt |
|---|---|
| `products` | Was die Kundin sieht: Name, Kategorie, VK, MwSt. Die ID ist dieselbe wie im Frontend |
| `suppliers` | Lieferanten: Kernvorrat oder Partner, Bestell-E-Mail, Bestellweg, Feed, Versandkosten, Lieferzeit |
| `offers` | Lieferanten-Angebot pro Produkt: Artikelnummer, EK netto, Bestand, Priorität |
| `packages` | Paket-Vorlagen für den Rechner (Starter, BBK, Familie, Langzeit) |
| `orders`, `order_items` | Bestellung mit Positionen, gewähltem Lieferanten und EK für die Marge |
| `fulfillments` | Lieferaufträge: ein Lieferant pro Auftrag, mit Status, Frist und Sendungsnummer |
| `events`, `outbox` | Verlauf jeder Bestellung und alle Mails (Postausgang) |

## Verwaltung (`/admin`)

- **Heute:** Kennzahlen der letzten 7 Tage und eine Liste „Braucht deine Aufmerksamkeit“. Darin stehen
  ungesendete Lieferaufträge, fehlende Bestätigungen, überschrittene Lieferfristen, Bestandsprobleme,
  zu niedrige Marge, offene Vorkasse und Feeds, die zu lange nicht abgeglichen wurden.
  Darunter eine Ampel pro Lieferant.
- **Bestellungen:** Suche, Status, Marge. In der Detailansicht Lieferaufträge senden, ansehen, als CSV laden,
  als bestätigt oder versendet markieren und Probleme melden.
- **Produkte:** VK ändern (gilt sofort im Shop), Artikel ein- oder ausblenden, Lieferanten pro Produkt pflegen.
- **Lieferanten:** Stammdaten, CSV-Import (Spalten `Artikelnummer;Bestand;EK`) und Feed-Adresse für den
  automatischen Abgleich.
- **Postausgang:** alle Mails. Ohne Mail-Dienst bleiben sie hier liegen und lassen sich kopieren.

## Für den echten Betrieb

- **Server:** ein kleiner Server, z. B. bei Hetzner oder einem anderen deutschen Hoster, mit HTTPS.
  Die Datei `server/data/shop.db` muss täglich gesichert werden.
- **Zahlung:** Stripe-Konto anlegen, Webhook auf `https://DEINE-DOMAIN/api/stripe/webhook` mit diesen
  Ereignissen einrichten: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
  `checkout.session.async_payment_failed`, `checkout.session.expired`.
- **Mail:** Brevo-Konto anlegen (Anbieter aus der EU) und eine eigene Absenderadresse bestätigen.
- **Rechtliches:** muss vor dem ersten echten Verkauf geklärt sein (Lebensmittel-Registrierung, LUCID, EAR,
  GPSR, AGB und Widerruf).
- **Noch offen:** Rechnungen als PDF, Retouren und Kundenkonto.
