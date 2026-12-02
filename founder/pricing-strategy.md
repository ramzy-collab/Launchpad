<!-- /founder:pricing-strategy · 2026-12-02 · input: freemium with limited usage, paid pro for individuals, paid for teams, paid for enterprise -->
# Formelab pricing strategy

Assumption: the product is Formelab as the repo describes it: a host where people and their AI tools publish small web apps, with sign-in, per-app storage, form responses, secrets, MCP access (publishing from AI tools, and each app's own address for AI tools), connected apps (Gemini, Google Sheets, custom connectors) and custom domains.
Assumption: Gemini calls run on each owner's own API key (the code stores a key per owner), so AI costs are not Formelab's.
Assumption: your fixed monthly costs (salaries, tools) are unknown. They are a placeholder below.

Your idea is mostly right. Two changes: limit **apps and storage**, not "usage" in requests, because the people who build with AI don't think in requests and can't predict them. And don't print an Enterprise price, because SSO connections alone cost you $125/mo each (see section 4).

## 1. Pricing model analysis

| Model | Fit score | Pros | Cons |
|-------|-----------|------|------|
| Flat subscription | 4 | Easy to predict for solo builders | Leaves money on the table with big teams |
| Usage-based | 2 | Tracks Cloudflare costs exactly | Your costs are pennies per user, so metering adds friction for no margin gain |
| Per-seat | 4 | Fits teams where several people publish | Punishes viewers if you charge for them |
| Freemium | 5 | AI-built apps spread by link, and every shared app is an ad | Free users cost hosting forever |
| Credits | 1 | Works for AI generation | You don't pay for generation, so nothing to meter |
| One-time purchase | 1 | Simple | Hosting is an ongoing cost |

**Recommendation:** freemium plus flat Pro plus per-editor Team, because free apps spread by sharing, and charging only people who publish (viewers free) copies the Vercel model that buyers already accept.

## 2. Tier design

### Free: $0
- 3 live apps
- Publish from Claude and other AI tools through the Formelab MCP connector
- AI access (MCP) on 1 app, so people can use it from Claude
- Connected apps: Gemini and Google Sheets only, Gemini on your own key, 1,000 calls a day
- 500 form responses per app (code limit today is 5,000)
- 10 members per app
- Apps on `name.formelab.app` only

Publishing through MCP stays free on every plan, because it is how apps get made. Charging for it would stop the free plan from working.

**Upgrade trigger:** the 4th app, or a second app people want to reach from Claude.

### Pro: $12/mo or $120/yr (17% off), for individuals
- 50 live apps
- AI access (MCP) on every app
- 10 custom connectors for your own APIs (code allows 50 per person, 20 per app)
- 1 custom domain
- 5,000 form responses per app
- 200 members per app
- Gemini up to 100,000 calls a day (the code maximum)
- Email support, 2 business-day reply

**Upgrade trigger:** a second person needs to edit the same apps, because Pro is one editor, or a second custom domain.

### Team: $20 per editor/mo or $200/yr per editor (17% off), minimum 2 editors
- Unlimited apps, AI access (MCP) on all of them
- Shared team space with roles (owner, editor)
- Unlimited viewers, free, up to 2,000 members per app (current code limit)
- 50 custom connectors per editor
- 5 custom domains
- 25,000 form responses per app
- Activity log per app, kept 1 year
- Email support, 1 business-day reply

**Upgrade trigger:** IT asks for SSO, an invoice, or a security review.

### Enterprise: from $1,500/mo billed yearly, sales-led
- Everything in Team
- SSO and directory sync (SAML through WorkOS)
- Unlimited custom domains
- Activity log export
- Contract, invoices, security questionnaire
- Named contact, 4-hour reply

Self-serve for Free, Pro and Team; Enterprise is sales-led, because SSO costs you per connection and every deal needs a contract.

## 3. Competitive pricing context

Checked 2026-12-02.

| Competitor | Price | What's included | Formelab sits |
|---|---|---|---|
| [Vercel](https://vercel.com/pricing) | Pro $20/mo per member, viewers free | Hosting for developers, usage billed on top | **Below** for Pro, **equal** for Team, because your buyers are less technical and get storage and sign-in built in |
| [Netlify](https://www.netlify.com/pricing/) | Personal $9/mo, Pro $20/mo with unlimited seats ([source](https://www.netlify.com/blog/pricing-netlify-for-3-billion-builders.md)) | Credit-based hosting | **Above** Personal by $3, because Netlify has no per-app sign-in or storage |
| [Replit](https://replit.com/blog/pro-plan) | Core $20/mo (up to 5 people), Pro $100/mo (up to 15 builders) | Build plus host, with AI agent | **Below**, because Replit includes its own AI and you don't |
| [Val Town](https://toolradar.com/tools/val-town/pricing) | Pro $21/mo (third-party source; Val Town's own page not confirmed) | Hosted scripts and small apps | **Below**, same reason as Replit |

Watch out: Netlify Pro at $20 with unlimited seats is cheaper than your Team plan at 2+ editors. Your answer is that Netlify doesn't give apps sign-in, roles or storage. Say that on the pricing page.

## 4. Unit economics check

Sources: [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/), [Cloudflare rates](https://www.cloudflare.com/rates/), [WorkOS](https://workos.com/pricing).

Known rates: Workers $5/mo account minimum, then $0.30 per extra million requests. R2 $0.015/GB-month. D1 includes 5 GB and 25 billion rows read. WorkOS sign-in free up to 1 million monthly active users; SSO $125 per connection a month.

Cost per user per month:

| | Free | Pro | Team (per editor) |
|---|---|---|---|
| Requests (Estimate: 50k / 1M / 2M) | $0.02 | $0.30 | $0.60 |
| R2 storage (Estimate: 0.1 / 1 / 2 GB) | $0.00 | $0.02 | $0.03 |
| D1 | $0 (within included) | $0 | $0 |
| Card fees (Estimate: 2.9% + $0.30) | $0 | $0.65 | $0.88 |
| Support (Estimate: 5 / 15 / 20 min a month at $60/hr) | $0 | $1.00 | $1.50 |
| **Total** | **$0.02** | **$1.97** | **$3.01** |
| **Gross margin** | | **84%** | **85%** |

Custom domains: Cloudflare includes 100 custom hostnames, then $0.10 each a month ([Cloudflare for SaaS plans](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/)), so even 5 per Team editor adds $0.50 at most. They belong in paid plans because they signal a serious project, not because they cost much.

Enterprise: SSO $125 + support Estimate $300 = $425 against $1,500, so 72% margin. Below $500/mo the SSO cost eats the deal, which is why there is a floor.

Break even: Pro contributes $10.03 a customer, a Team editor $16.99. For [your monthly fixed costs], divide: at an Estimate of $5,000/mo you need 500 Pro customers, or 295 Team editors, or a mix such as 200 Pro + 177 editors.

Target blended ARPU: **$25 per paying account**, because a 2-editor Team ($40) pulls the average up from Pro ($12). If ARPU stays near $12, teams aren't adopting and the Team pitch needs work.

## 5. Pricing psychology

- **Anchoring:** show Team first on wide screens, per editor, next to "Vercel charges $20 per member". Pro at $12 then reads as cheap, because the eye lands on $20 first.
- **Decoy:** Pro's 1-editor limit is the decoy for groups. A 2-person team sees Pro x2 = $24 with no shared space, versus Team at $40 with roles and an audit log. Most small groups will take Pro anyway, which is fine: Team targets 3+.
- **Annual framing:** say "2 months free", not "17% off", because months are easier to picture than a percentage. Default the toggle to yearly.

## 6. Launch pricing vs. scale pricing

- **Launch price:** Pro $8/mo for anyone off the waitlist who pays in the first 90 days, locked for 12 months. Team at full price. Because the waitlist is your warmest audience and a lower price gets you the paying users you need to learn which limits matter.
- **Grandfathering:** founding Pro members keep $8 for 12 months, then move to the current price with 60 days' notice and the option to lock a year at the old price by paying annually. Because a hard cutoff with notice is fair and still raises revenue.
- **Price increases:** raise Pro to $15 when any of these hold for 2 months: free to paid conversion above 5%; monthly churn on Pro below 3%; more than half of new Pro sign-ups pick annual. Introduce Enterprise publicly once 3 Team accounts ask for SSO, because that proves the demand before you take on the per-connection cost.

---
Saved to `founder/pricing-strategy.md`. Next: `competitor-matrix` to confirm the Val Town and Replit prices on their own pages, and `persona-gen` to check who actually buys Team.
