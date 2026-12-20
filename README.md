# WLC Group dispatch wall relay

A small service that holds the Samsara and Alvys keys and feeds the dispatch room TV wall.
It also serves the wall page itself, so the Yodeck player only needs one web address.

| Address | What it is |
|---|---|
| `/wall/?key=YOUR_KEY` | The TV wall (open this in Yodeck) |
| `/dispatch.json?key=YOUR_KEY` | The data feed the wall reads |
| `/?key=YOUR_KEY` | Status page: shows whether Samsara, Alvys, weather and the sheet are OK |
| `/healthz` | Health check for Render |

## Put it on GitHub

1. Create a new **private** repository on GitHub, for example `wlc-dispatch-relay`.
2. Upload every file and folder from this package (Add file > Upload files), keeping `public/` as a folder.
3. Do not add `settings.env` or any real key to the repository. Keys go into Render only.

## Deploy on Render

1. In Render choose **New > Blueprint** and pick the GitHub repository. Render reads `render.yaml`.
2. Render asks for the secret values. Enter them there:
   - `SAMSARA_TOKEN`: Samsara > Settings > API Tokens, with "Read Vehicle Statistics".
   - `ALVYS_CLIENT_ID`, `ALVYS_CLIENT_SECRET`: Alvys > Settings > Connections > API Keys (read trips and loads).
   - `GROSS_GOAL`: this month's company gross goal in dollars.
   - `DISPATCHERS`: `AlvysDispatcherId=Name:monthly goal; NextId=Name:goal` (can be filled in later).
   - `SHEET_ID`: the Google Sheet with the Attention and Goals tabs (optional).
   - `CONTACT_EMAIL`: an email for the National Weather Service to reach you (they ask for one).
3. Render creates `ACCESS_KEY` for you. Find it under the service's **Environment** tab. It is the key in the addresses above.
4. When the deploy finishes, open `https://YOUR-SERVICE.onrender.com/?key=YOUR_KEY`. Each source should say OK;
   a PROBLEM line says why (wrong key, missing permission, sheet not shared).
5. In Yodeck add a **Web Page** with the address `https://YOUR-SERVICE.onrender.com/wall/?key=YOUR_KEY`
   and assign it to the dispatch screen.

## Things to know

- **Free plan sleeps.** Render's free web services stop after about 15 minutes with no visitors and take up to a
  minute to wake. While the TVs are on, the wall asks for data every 30 seconds, which keeps it awake.
  A paid instance never sleeps.
- **RPM formula** is set by `RPM_REVENUE` (`total` or `linehaul`) and `RPM_MILES` (`all` or `loaded`).
- **Month rule:** a trip counts when it was delivered this month (`TIMEZONE`, default Chicago).
- **Targets** (`RPM_TARGET`, `REEFER_TARGET`, `DRYVAN_TARGET`, `FLATBED_TARGET`, `LOADED_MILES_TARGET`) can be set as
  environment variables or in the sheet's Goals tab; the sheet wins.
- **Dispatcher names:** Alvys reports dispatcher IDs only. The status page lists the IDs seen this month; add each to `DISPATCHERS`.
- Changing an environment variable in Render restarts the service with the new value.
- To run it on your own computer instead: copy `settings.example.env` to `settings.env`, fill it in, and run `node relay.js`.

This relay was tested against stand-in copies of the Samsara, Alvys and weather services built from their published
documentation. It has not yet been run with real WLC keys: check the status page and compare the first numbers on
the wall with Alvys.
