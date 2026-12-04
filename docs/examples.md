# Everyday uses

Things people ask an agent to do with Overtake, with prompts that work. Each runs in its own
Space, in your Chrome, with your logins, while you keep working in your other windows.

## Reproduce a bug for QC or another developer

> *"Reproduce BUG-118 on staging: add to cart does nothing after a reload. Make a repro report
> for QC and record it."*

The agent marks each step with `browser_report`, notes what the key API does, compares expected
and actual values, and exports `report.md` with screenshots and a cURL to replay the request.
With `browser_record` it also writes a player page (or MP4 with ffmpeg). Open the side panel to
watch the steps and requests as they happen. Try it on the [Fernway demo shop](../demo/README.md).

## Smoke-test a deploy

> *"After the deploy, open staging, sign in as the test user, go through search, product page,
> cart and checkout up to payment. Tell me anything that errors in the console or returns 4xx or
> 5xx."*

For a flow you run often, have the agent write it once as a `browser_run` script and rerun the
file after each deploy; it returns only what the script returns.

## Check the pages a change touches

> *"I changed the header. Open the home page, a product page and the cart at 1440 and 390 wide
> and send me screenshots of the header."*

`browser_emulate` switches viewport and device; `browser_screenshot` takes element shots.

## Find out which API a screen uses

> *"On the orders page, which requests load the table? Give me the endpoint, the query
> parameters and one response, and write a cURL for it."*

Action results and `browser_network` list the requests with credentials masked.

## Fill in the same form many times

> *"Create these 12 test customers in the admin, one per row of customers.csv."*

The agent writes a `browser_run` script that loops over the rows, instead of one tool call per
field.

## Read data out of a web app

> *"Export the open invoices from the billing dashboard as a table: number, customer, amount,
> due date."*

`browser_evaluate` reads the DOM as JSON, which is faster and more exact than screenshots.

## Compare two environments

> *"Open the pricing page on staging and on production side by side and list what differs."*

Each environment gets its own tab or Space; the agent compares snapshots or extracted values.

## Hand over when a human is needed

> *"Log in to the vendor portal and download last month's statements."*

When the portal asks for a 2FA code or a CAPTCHA, the agent calls `space_handoff`: the Space
shows "Needs you", you do that one step, give control back, and the agent continues.
