# Mein Vorratsplan – Shop-Prototyp

Klickbarer Prototyp für einen Onlineshop für Notvorrat nach den Empfehlungen des
Bundesamts für Bevölkerungsschutz und Katastrophenhilfe (BBK).

> Prototyp mit Beispielpreisen. Es werden keine Bestellungen ausgeführt.

## Inhalt

- Startseite, Kategorien, Produktseiten mit Galerie
- Vorratsrechner in 5 Schritten (Haushalt, Dauer, Ausstattung inkl. vegetarisch/vegan
  und Unverträglichkeiten, Situationen, Ergebnis)
- Fertige Pakete (Starter, BBK, Familie, Langzeit)
- Warenkorb und Merkzettel (im Browser gespeichert)
- Ratgeber mit vier Artikeln, Seiten „Was ist das BBK?“ und „Notfall-Apotheke“

## Shop-Backend

Im Ordner `server/` liegt der eigene Shop-Server für den Dropshipping-Betrieb: Preise, Kasse, Aufteilung der
Bestellungen auf Lieferanten und die Verwaltung unter `/admin`. Anleitung in [server/README.md](server/README.md).
Ohne laufenden Server (z. B. auf GitHub Pages) bleibt die Seite ein Prototyp: Es wird nichts bestellt.

## Aufbau

```
index.html   Die komplette Seite (HTML, CSS, JavaScript in einer Datei)
server/      Shop-Backend (Node.js, SQLite, Stripe), Verwaltung unter /admin
obj/         Freigestellte Produktbilder (WebP)
life/        Lifestyle-Fotos (JPG)
fotos/       Keyvisual
.nojekyll    Damit GitHub Pages die Dateien unverändert ausliefert
```

Es gibt keinen Build-Schritt und keine Abhängigkeiten. Die Schriften
(Bricolage Grotesque, Inter) werden von Google Fonts geladen.

## Lokal ansehen

`index.html` im Browser öffnen, oder einen kleinen Server starten:

```bash
python3 -m http.server 8000
# dann http://localhost:8000 öffnen
```

## Auf GitHub Pages veröffentlichen

1. Repository auf GitHub anlegen und diesen Ordner hochladen:
   ```bash
   git init
   git add .
   git commit -m "Mein Vorratsplan Prototyp"
   git branch -M main
   git remote add origin https://github.com/DEIN-NAME/mein-vorratsplan.git
   git push -u origin main
   ```
2. Auf GitHub: **Settings → Pages → Source: Deploy from a branch**, Branch `main`, Ordner `/ (root)`.
3. Nach ein bis zwei Minuten ist die Seite unter
   `https://DEIN-NAME.github.io/mein-vorratsplan/` erreichbar.

## Hinweise

- Preise, Lieferzeiten und Produktinhalte sind Beispiele und müssen vor dem Start mit
  echten Lieferanten abgeglichen werden.
- Impressum, Datenschutz und AGB sind Platzhalter.
- Die Produkt- und Lifestyle-Bilder sind KI-generiert.
- Mengenangaben im Ratgeber nach den Checklisten des BBK; allgemeine Hinweise, keine
  verbindlichen Vorgaben.
