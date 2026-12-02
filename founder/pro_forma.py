"""Formelab 3-year pro forma. Monthly model, summed by year. Every input is an estimate; edit SCENARIOS."""
SCENARIOS = {
    #        new signups month 1, monthly growth Y1/Y2/Y3, % of signups to Pro, to Team, paid churn/mo Pro, Team, enterprise accounts live by end of Y1/Y2/Y3
    "low":  dict(s0=15, g=(.06, .04, .03), pro=.020, team=.005, churn_pro=.05, churn_team=.03, ent=(0, 0, 1)),
    "base": dict(s0=30, g=(.10, .06, .04), pro=.032, team=.008, churn_pro=.04, churn_team=.02, ent=(0, 1, 3)),
    "high": dict(s0=60, g=(.14, .08, .05), pro=.060, team=.020, churn_pro=.03, churn_team=.015, ent=(0, 2, 6)),
}
BETA_USERS, BETA_CONVERT = 25, .08      # warm pre-beta users; share who buy Pro at launch
EDITORS_PER_TEAM = 3
ANNUAL_SHARE = .30                      # paid on yearly plans (2 months free)
PRO = 12 * (1 - ANNUAL_SHARE) + 10 * ANNUAL_SHARE          # $11.40 effective a month
TEAM_SEAT = 20 * (1 - ANNUAL_SHARE) + (200 / 12) * ANNUAL_SHARE
LAUNCH_PRO, LAUNCH_MONTHS, LOCK = 8, 3, 12                 # $8 Pro for buyers in months 1-3, for 12 months
ENT_PRICE = 1500
FREE_CHURN = .06                        # free users who go inactive each month
COST = dict(free=.02, pro=1.97, seat=3.01, ent=425, fixed=5 + 200)   # fixed: Cloudflare $5 + tools/domains, no salaries

def run(s0, g, pro, team, churn_pro, churn_team, ent):
    free, pro_full, pro_launch, teams = BETA_USERS * (1 - BETA_CONVERT), 0.0, BETA_USERS * BETA_CONVERT, 0.0
    launch_cohorts = {1: pro_launch}
    signups, years = s0, []
    for y in range(3):
        acc = dict(rev=0, cogs=0, signups=0)
        for m in range(12):
            month = y * 12 + m + 1
            if month > 1:
                signups *= 1 + g[y]
            acc["signups"] += signups
            free = free * (1 - FREE_CHURN) + signups * (1 - pro - team)
            new_pro = signups * pro
            if month <= LAUNCH_MONTHS:
                pro_launch += new_pro
                launch_cohorts[month] = launch_cohorts.get(month, 0) + new_pro
            else:
                pro_full += new_pro
            # launch price ends after 12 months: move that cohort to full price
            ending = launch_cohorts.pop(month - LOCK, 0) * (1 - churn_pro) ** LOCK if month > LOCK else 0
            pro_launch, pro_full = pro_launch - ending, pro_full + ending
            pro_launch *= 1 - churn_pro
            pro_full *= 1 - churn_pro
            teams = teams * (1 - churn_team) + signups * team
            start = ent[y - 1] if y else 0
            ents = start + (ent[y] - start) * (m + 1) / 12   # deals land evenly through the year
            seats = teams * EDITORS_PER_TEAM
            acc["rev"] += pro_launch * LAUNCH_PRO + pro_full * PRO + seats * TEAM_SEAT + ents * ENT_PRICE
            acc["cogs"] += free * COST["free"] + (pro_launch + pro_full) * COST["pro"] + seats * COST["seat"] + ents * COST["ent"] + COST["fixed"]
        mrr = pro_launch * LAUNCH_PRO + pro_full * PRO + seats * TEAM_SEAT + ents * ENT_PRICE
        years.append(dict(acc, free=free, pro=pro_launch + pro_full, teams=teams, ent=ents, mrr=mrr))
    return years

if __name__ == "__main__":
    for name, p in SCENARIOS.items():
        print(f"\n{name.upper()}")
        print(f"{'Year':<6}{'Signups':>9}{'Free':>8}{'Pro':>7}{'Teams':>7}{'Ent':>5}{'Revenue':>11}{'Costs':>9}{'Gross profit':>14}{'Margin':>8}{'Exit ARR':>11}")
        for i, r in enumerate(run(**p), 1):
            gp = r["rev"] - r["cogs"]
            print(f"{i:<6}{r['signups']:>9,.0f}{r['free']:>8,.0f}{r['pro']:>7,.0f}{r['teams']:>7,.0f}{r['ent']:>5.0f}"
                  f"{r['rev']:>11,.0f}{r['cogs']:>9,.0f}{gp:>14,.0f}{gp / r['rev']:>8.0%}{r['mrr'] * 12:>11,.0f}")
