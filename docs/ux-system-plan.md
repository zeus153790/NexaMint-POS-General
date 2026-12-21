# NexaMint General POS — Compact UX System Plan

Date: 2026-12-21 · Base: main `a06ae96` (PR #35) · Branch: `ux-compact-redesign`

## Why this redesign exists (Zeus, phone screenshots 2026-12-21)

1. The UI takes too much vertical space; reaching the payment confirm button
   requires scrolling.
2. On Sell, the products, Pay and Scan are too far from the thumb.
3. The full cash-shift panel sits in the middle of Sell and makes it messy;
   shift work belongs in its own Shift tab.
4. The whole system should be simple and compact, with button placement
   following human psychology instead of stacking every control at full size.

Nothing is removed. Every function below keeps its view id, role gate and
module gate; only placement, size and disclosure change. Glass and Classic
share one layout; the theme only changes material.

## Psychology rules used (and where)

| Principle | Rule in this system | Main places |
| --- | --- | --- |
| Fitts's law | The action that completes the current job is the biggest target and sits at a screen edge (sticky bar / sticky footer), so distance + size both favour it. | Sticky cart bar Pay, payment confirm footer, cart Pay beside Total |
| Hick's law | Few choices at the first decision point; the long tail is one tap deeper, never deleted. | 4 primary payment tiles + compact secondary row; grouped nav (4 groups) instead of 12 flat items |
| Chunking | Related controls form one visual chunk with one label; unrelated jobs never share a chunk. | Nav groups Daily/Inventory/Money/Manage; cash received+change one row; quick amounts one chip row |
| Proximity | A control sits next to the number/thing it acts on. | Pay beside Total; Scan beside Search; queue badge on queue icon; discount beside cart lines |
| Recognition > recall | State is shown, not remembered: counts, badges, totals, shift status are always visible where the decision happens. | Held badge, cart count+total bar, shift chip, tendered/remaining in split |
| Thumb zone | On phones, primary actions live in the bottom third; top of screen is read-only context. | Bottom nav, sticky cart bar above it, payment footer, cart sheet |
| Progressive disclosure | Rare/advanced work starts collapsed behind a labelled row; the common path is one screen. | Manual item, customer (optional), receipt options, pack fields (edit-only), payout/cash-in, denomination count |
| Defaults | The most common answer is pre-selected so the common sale is confirm-only. | Exact cash default, Cash method default, retail tier default, All counters |
| Feedback | Every tap answers immediately: totals move, badges update, toasts name the result. | Cart bar total, scan toast/sound, sync/live pill, held badge |
| Error prevention | Irreversible/side-effect actions name their effect and need an explicit confirm; destructive actions are separated and coloured. | Confirm label names method+amount+print; reprint confirm modal; clear-cart confirm; void/delete separated from save |
| Consistency | Same job = same place, same shape, same words in English and Burmese, in Glass and Classic. | One density token set, one header pattern, one sticky-footer pattern, i18n parity compile-enforced |
| Hierarchy | One primary action per screen; everything else is visibly secondary or tertiary. | Pay > Scan/Queue > manual item; Save > advanced > destructive |
| Cognitive load | No duplicated numbers: a figure appears once, where it is used. Decorative stat cards that repeat the cart are removed. | Sell header stat cards removed; compact stat strips elsewhere |

## Measurable targets

| Target | Before (v8) | After (this redesign) |
| --- | --- | --- |
| Sell first viewport, 390×844 | Topbar + workspace header + Cart/Total/Products stat cards + full shift panel before products; product grid starts below the fold | Search+Scan row, category/frequent chips, start of product grid all in first viewport; shift is one 40px chip |
| Sell taps to Pay (cart has items) | Scroll to find Pay/cart, or floating actions competing with header | 1 tap: sticky cart bar Pay always visible above bottom nav |
| Payment confirm, 390×844 and 360×740 | Confirm below customer + receipt sections; scroll required | Total in sticky header, confirm in sticky footer; 0 scroll to confirm for cash/wallet/split defaults |
| Payment method choice | 8–9 equal tiles | 4 primary tiles (Cash/MMQR/KBZPay/WavePay) + compact secondary row (AYA/CB/Bank/Credit-when-enabled/Split), all visible, none hidden |
| Cash tender | Received/change cards + quick grid + custom field stacked | Received/change one row, quick amounts one chip row, custom inline; Exact is the default |
| Owner nav | 12 flat items | 4 labelled groups (Daily/Inventory/Money/Manage); same view ids and gating |
| Touch targets | Mostly ≥44px, some small icon buttons | All interactive targets ≥44px (qty steppers, chips, nav, tiles) |
| Horizontal overflow | 0 at audited widths | 0 at 1280/390/360, every view (QA screenshots) |
| Density tokens | Ad-hoc paddings per layer | `--ux-*` tokens: space 4/8/12/16, control 44/48px, header 52px, radius 12/16, stat min 150px |
| Sticky actions | Pay could scroll away; modal footers in flow | Sticky: cart bar (phone), cart rail (desktop), payment header+footer, form action footers, search/filter toolbars where lists are long |

## Inventory: every role, view, function

Frequency = how often a typical shop touches it (H = many times/day,
M = daily, L = weekly/rare). Priority drives size/placement: H gets sticky
or first-viewport placement, M gets grouped nav + compact header, L gets
progressive disclosure.

### Cashier terminal (`client`, cashier role)

Bottom nav: **Sell · Held (badge) · Shift · Offline**. Manager terminal adds
**Returns** between Held and Shift.

| View (id) | Major functions | Problem before | New placement | Freq |
| --- | --- | --- | --- | --- |
| Sell (`pos`) | Search, camera scan, hardware scan code, frequent chips, counter tabs, product grid (variants, pack add, expiry badges), manual item, cart lines/qty, wholesale tier, discount (+manager PIN approval), hold order, clear cart, reprint last (confirm), Pay | Stat cards + full shift panel pushed products/Pay below fold; manual item full-size; queue/scan/pay floating far from cart | Shift = tiny chip (status + CTA to Shift tab); search+scan adjacent in one row; frequent/counter chips one scroll row each; compact product cards; manual item collapsed; phone: sticky cart bar (count, total, Pay) + tap opens cart sheet; desktop: catalog left, cart rail right sticky with Pay beside Total; held queue = Held bottom-nav/sidebar badge (no duplicate Sell header box or second Scan) | H |
| Payment (modal) | Cash exact/quick/custom + change, MMQR/KBZPay/WavePay/AYA/CB/Bank wallet QR + reference, split tenders, khaata credit + repayment, customer lookup/wholesale repricing, receipt/printer options, confirm+print, print retry | Confirm below the fold; all methods equal weight; customer + receipt always expanded | Sticky total header + sticky confirm footer (label names method + amount + print); primary/secondary method tiles; received/change one row; customer and receipt collapsed expandable rows (auto-open when a customer is selected) | H |
| Held orders (`orders`) | List held orders, resume, cancel (confirm), label, sync state | Header + controls took first viewport | Compact header, sticky controls, compact order cards; badge on nav + queue icon | H |
| Shift (`shifts`, new for cashier) | Open shift + opening float + note, active status, blind close count (denominations optional), expected hidden until counted, variance note, print close summary, own shift history (expected/variance hidden from plain cashier) | Whole panel embedded in Sell | Own tab reusing `CashShiftPanel`; history below with expected-cash privacy for plain cashiers | M |
| Offline (`sync`) | Queued sales/orders/repayments, retry, dead-letter reasons, reprint (confirm) | Giant summary rows on phone | Compact summary strip, compact queue rows, sticky sync actions | M |

### Manager terminal (`client`, manager role)

Everything a cashier has, plus:

| View (id) | Major functions | Problem before | New placement | Freq |
| --- | --- | --- | --- | --- |
| Returns (`returns`) | Receipt lookup, return quantities, refund method (incl. credit), offline queue | Long form, confirm far from totals | Compact header, sticky lookup, sticky confirm footer next to refund total | M |
| Shift (`shifts`) | Cashier shift work + drawer payouts, cash-ins, payout reversal, all-shift dashboard with expected cash | Payout forms inside Sell | Shift tab: own panel (payout/cash-in collapsed disclosures) + dashboard below | M |
| Sell discount approval | Manager PIN approves cashier discount | — (already inline) | Stays inline in cart sheet/rail beside discount | M |

### Shop owner (`shop_owner`)

Sidebar/bottom nav grouped: **Daily** (Held orders, Cash shifts, Activity,
Offline) · **Inventory** (Products, Stock) · **Money** (Reports, Finances,
Business tools) · **Manage** (Team, Branches, Settings). Module gating is
unchanged (e.g. Held needs `open_orders`, Reports `reports`, Finances
`profit_loss_reports`, Tools `business_calculator`, Branches
`multi_branch`). Landing view stays Reports.

| View (id) | Major functions | Problem before | New placement | Freq |
| --- | --- | --- | --- | --- |
| Held orders (`orders`) | Same as cashier, owner access | See cashier | Same compact layout | M |
| Cash shifts (`shifts`) | Open drawers, expected cash, close-out history, branch scope | Tall summary cards | Compact stat strip + compact records | M |
| Activity (`activity`) | Price/cost changes, PIN/role changes, terminals, returns, app errors, filters | Filter row + list stacked tall | Compact header, sticky filter row, compact list rows | M |
| Offline (`sync`) | Queue, retry, dead letters, reprint confirm | See cashier | Same compact layout | M |
| Products (`products`) | Stat strip, create/edit (cost/price/stock/counter/barcode/expiry opening lot/wholesale; pack edit-only advanced), variants, CSV import/price-update/export, search/list, delete | Big form boxes (fixed v5), stat overflow (fixed), long page | Compact header + primary action, sticky search, compact stats, form sections with sticky save footer, destructive separated | M |
| Stock (`inventory`) | Valuation, receive stock (multi-line, supplier, credit/payables, expiry lots/FEFO), count corrections, write-offs, expiry list, reorder list + CSV | Many stacked panels | Compact section headers, sticky receive actions, compact tables/cards, advanced collapsed | M |
| Reports (`reports`) | Period segments, revenue/COGS/margin, payment + cashier splits, previous-period compare, top products, inventory health, downloads | Tall stat cards, vertical labels (fixed v6) | Compact toolbar sticky, compact stat grid, one-line money | M |
| Finances (`financial`) | Accrual P&L, expenses, payment balances/accounts, branch-aware export, audit history | Dense tabs + filters | Compact tabs/filters sticky, compact tables, sticky form footers | M |
| Business tools (`tools`) | Margin calculator, break-even, targets, history | Calculator cards tall | Compact tool grid, inputs beside results | L |
| Team (`team`) | Cashier/manager PIN identities, role, branch assignment, deactivate | Form + list stacked | Compact header, sticky create action, compact rows, destructive separated | L |
| Branches (`branches`) | Branch register/edit, stock assignment, terminal accountability | Card grid tall | Compact cards/forms, sticky save footer | L |
| Settings (`settings`) | Checkout/tax, counters, customers + khaata, suppliers + payables, payment operations (wallet accounts/QR), expenses, scan cooldown, receipt settings | One long stack of full-size cards; customers/suppliers buried | Compact section cards with sticky section headers; each manager keeps search + primary action at its top; advanced collapsed | M |

Customers/Khaata and Suppliers/Payables live inside Settings (module-gated)
and in Payment (lookup/credit/repayment); their placement does not change,
only density: compact lists, sticky search/add, sticky form footers.

### Platform admin (`super_admin`)

| View (id) | Major functions | Problem before | New placement | Freq |
| --- | --- | --- | --- | --- |
| Platform Admin (`admin`) | Client shops list/create, module assignment, plan/subscription + billing invoices (issue/paid/void), provisioning | Hero + KPI cards tall; billing below fold | Compact header, compact KPI strip, sticky client search/actions, billing as compact section with sticky actions, destructive (void/suspend) separated | M |

### Shared chrome

| Surface | Before | After |
| --- | --- | --- |
| Topbar | Brand + branch + language + theme + status + calculator + offline + lock + logout, wrapping tall/overlapping brand on phone | Desktop one compact row (52px); phone clean two rows (~100px): full NexaMint POS brand + status/lock/logout, then branch/context + language/theme + calculator/offline icons; no overlap or brand truncation |
| Workspace header | Eyebrow + title + long description + Cart/Total/Products stat cards on every view; Sell duplicated Scan/queue beside search/Held nav | Sell has no workspace-header box (one Scan beside search, Held badge in nav); other views title + one-line context only, description hidden on phone |
| Sidebar (desktop) | Flat list, tall shop card | Compact shop context, grouped nav with group labels, 44px rows, held badge |
| Bottom nav (phone) | Flat scroll row | Cashier: 4–5 equal thumb targets, no scroll. Owner: grouped scroll row with separators; active item always visible |
| Modals/forms | Footer actions in flow, scroll to save | Sticky action footer; cancel secondary left, primary right; destructive separated and confirmed |
| Toasts | Bottom, could cover Pay | Above sticky bars, auto-dismiss, names the result |

## What deliberately does not change

- View ids, role gates (`utils/viewAccess.ts` stays the single allow-list;
  cashier gains `shifts`, manager keeps `returns`), module gates, plan gates.
- Money, sync, realtime, offline queue, blind-count privacy, discount
  approval, print-confirm gates: logic untouched, placement only.
- Burmese/English parity: every new string lands in both dictionaries
  (compile-enforced). Wallet names, PIN, SKU stay English as shops say them.
- Glass/Classic: identical layout and density; only material differs.

## QA contract for this redesign

- Screenshots at 1280 and 390 (360 for Sell/Payment) for: Sell empty/cart,
  cart sheet, Shift, Held, Offline, Payment cash/wallet/split, Products
  create/edit, Stock, Customers, Suppliers, Reports, Finances, Activity,
  Settings, Staff, Branches, Returns, Platform — via demo mode and exact
  markup injection where demo cannot reach a role.
- `overflowX = 0`, no overlap/clipping/holes, sticky bars visible, Burmese
  and money readable, payment confirm visible without scroll at 390×844
  and 360×740.
- Tests: viewAccess (Shift by role), nav grouping, payment confirm
  visibility helpers; full suite + typecheck + build green; CI green before
  merge; deploy verified by changed asset + live markers.
