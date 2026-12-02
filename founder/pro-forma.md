<!-- pro forma · 2026-12-02 · 3-year projection from founder/pricing-strategy.md, 25 pre-beta free users -->
# Formelab 3-year pro forma

All inputs are estimates. The model is `founder/pro_forma.py` (monthly, summed by year); run `python3 founder/pro_forma.py` after changing its inputs.

| Revenue by year | Year 1 | Year 2 | Year 3 | ARR at end of Year 3 |
|---|---|---|---|---|
| Low | $763 | $2,287 | $13,987 | $23,268 |
| Base | $2,602 | $20,986 | $63,587 | $88,781 |
| High | $13,648 | $97,395 | $294,162 | $418,075 |

Base without Enterprise: $2,602, $11,236, $26,087 (ARR $34,781 at end of Year 3).

Base gross profit: -$372, $13,695, $45,746. Costs cover hosting, card fees, support time, SSO and $205/mo fixed. No salaries, marketing or legal.

Key inputs (base): 30 new sign-ups in month 1, growing 10%/6%/4% a month in years 1/2/3; 3.2% of sign-ups buy Pro, 0.8% buy Team (3 editors); Pro churn 4%/mo, Team 2%/mo; 30% pay yearly; 8% of the 25 pre-beta users buy Pro at the $8 launch price; Enterprise accounts 0/1/3 at $1,500/mo. Conversion range from [ChartMogul's conversion report](https://chartmogul.com/reports/saas-conversion-report/) (3% to 5% good for freemium).
