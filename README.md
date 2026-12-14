# Frågebatteri RAG

Statisk webbapp (öppna `index.html`) som tar fram ett frågebatteri om styrande dokument:

1. **Urval** – minst 3 dokument. Klistra in (eller ladda upp) texten så läser LiteLLM ut dokumentnummer och titel;
   knappen *Hämta nummer och titel ur texten* gör om det. Kontrollera resultatet.
2. **Informationskontroll** – persondata rensas av `gemma-4-31B-it` via LiteLLM
   (adressen i rutan **URL:** i DOKUMENT-analys). Modellen är fast.
   Dokumenten rensas ett i taget och i delar om högst 2 500 tecken (delade mellan stycken, rader eller meningar). Varje del
   skickas i ett eget anrop med bara instruktionen och delen, så kontexten börjar om för varje del och varje dokument. Svarar
   modellen att delen är för lång, eller blir svaret avkortat, delas delen på mitten och skickas igen (ned till 300 tecken).
   Efter modellen ersätts kvarvarande personnummer, e-post och telefonnummer lokalt. Granska, rätta och godkänn.
   *Visa vad som ändrats* listar varje ändring med lite text före och efter: det borttagna överstruket, det inlagda i grönt,
   och en sammanfattning per typ (NAMN, TELEFON …). En ändring som inte är en platshållare markeras *annan ändring* –
   kontrollera då att modellen inte har ändrat innehållet. Listan uppdateras när den rensade texten rättas för hand.
   Eftersom originaltexten inte sparas kan ändringarna bara visas tills sidan laddas om.
   Originaltexten sparas inte efter rensning.
3. **Avgränsning och val av alternativ** – valfri *avgränsning* (fokusområde, målgrupp/roll, vad som utesluts och vilka
   dokument frågorna får bygga på). Därefter ett av två alternativ:
   - **A – Lokalt med gemma-4 (automatiskt):** *Generera frågebatteri med gemma-4* låter DOKUMENT-analys skapa batteriet
     från den rensade texten; *Lägg in i frågebatteriet* i panelen för över det till steg 5. Kräver inklistrad text.
   - **B – Manuellt via Gemini Notebook:** ladda ner de rensade .txt-filerna i steg 2, ladda upp dem i NotebookLM,
     (valfritt) förbättra prompten med metaprompten i ChatGPT/Claude, och fortsätt i steg 4.
4. **Alternativ B: Gemini Notebook** – kopiera prompten, klistra in Geminis JSON-svar och importera. Appen har ingen
   koppling till Gemini; allt flyttas för hand.
5. **Frågebatteri** – 4 frågor om villkorad logik + 4 om sammanvägning, kontroll och export (JSON/Markdown).

## Avgränsning (scope)

AI-panelens rad *Scope* visar vad frågorna avser. Utan avgränsning används hela det godkända underlaget. Med avgränsning
läggs den in i metaprompten och Gemini-prompten, DOKUMENT-analys får bara de valda dokumenten och avgränsningen skickas med varje
fråga i panelen.

## Offlineversion

`dist/dokument-fragebatteri-offline.html` är en enda fil med allt inbäddat. Ladda ner den och öppna den i webbläsaren,
utan server eller installation. All AI kräver nätverk till LiteLLM (internt nät/VPN).
Bygg om efter ändringar: `node build-offline.mjs`.

## Nyckel och endpoint

All AI går via LiteLLM med modellen `gemma-4-31B-it`: utläsning i steg 1, rensning i steg 2 och analysen i DOKUMENT-analys-panelen.
Det finns inga inställningar eller modellval. Överst i DOKUMENT-analys finns två rutor:

- **URL:** – klistra in LiteLLM-länken (slutar på `/v1`). Den sparas och visas.
- **Nyckel:** (Nyckel Byggverket) – sparas men visas aldrig igen. Skriv in en ny för att byta.

Båda sparas i webbläsaren för den här appen (`dokument-fragebatteri:ai-providers`). Anslutningen testas automatiskt mot gemma
när någon av dem läggs in och när sidan laddas.
Anger servern modellens kontextstorlek visas den i testet, t.ex. *✓ Ansluten – gemma-4-31B-it finns, kontext 64K token*
(`max_model_len` från vLLM, eller `max_input_tokens`/`max_tokens` i LiteLLM:s `/model/info` om de är angivna där).
Panelen får bara rensad text från godkända dokument. Föreslagna frågebatterier kan läggas in i steg 5 och ångras.

### URL och nyckel i länken

URL och nyckel kan skickas med i länken till appen, t.ex. på github.io:

```
https://<konto>.github.io/<repo>/DOKUMENT-fragebatteri/#url=https://<litellm-värd>/v1&nyckel=<nyckel>
```

`?url=…&nyckel=…` fungerar också, men använd `#`: allt efter `#` skickas aldrig till webbservern och hamnar inte i dess loggar.
Appen sparar värdena i webbläsaren, tar direkt bort dem ur adressfältet och testar anslutningen.
En ny URL måste godkännas i en dialog, eftersom nyckel och dokumenttext skickas dit.

Länken innehåller nyckeln och ska hanteras som ett lösenord: skicka den inte i öppna kanaler och dela den inte vidare.
Ursprungslänken kan ligga kvar i chatt, e-post eller webbläsarens historik. På github.io delar alla sidor under samma
konto lagring i webbläsaren.

`scripts/ai-assist.js` är appens egen AI-panel (RAG AI-panelen) och underhålls i det här repot. Det som skiljer sig för
appen ställs in med mount-alternativen (`providers`, `localModel`, `localEndpoint`, `defaults`, `providerKey`, `keyOnly`,
`keyLabels`, `onKey`, `urlLabels`, `onUrl`, `setUrl`, `scopePreamble`, `onLocalModel`).

## Krav

- Nätverksåtkomst till LiteLLM (internt nät/VPN) och en LiteLLM-nyckel.
- LiteLLM måste tillåta appens origin (CORS), på samma sätt som för AI-panelen.
