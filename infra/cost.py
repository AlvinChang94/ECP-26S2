"""Private, read-only account and budget summary. Never run this in public CI."""
import argparse
from datetime import timezone
from decimal import Decimal

import boto3

from publish import REGION


def money(value):
    return f"{value['Unit']} {Decimal(value['Amount']):,.2f}" if value else "unavailable"


def show(plan, budget, alerts):
    credit = plan.get("accountPlanRemainingCredits")
    expires = plan.get("accountPlanExpirationDate")
    print("Account plan", plan["accountPlanType"], plan["accountPlanStatus"])
    if credit:
        print("Remaining account credits", money(dict(Amount=credit["amount"], Unit=credit["unit"])))
    else:
        print("Remaining account credits unavailable")
    if expires:
        print("Plan expiry", expires.astimezone(timezone.utc).isoformat())
    if budget["BudgetType"] != "COST" or budget["TimeUnit"] != "MONTHLY":
        raise SystemExit("The stack budget is no longer a monthly cost budget.")
    spend = budget.get("CalculatedSpend", {})
    print("Monthly budget limit", money(budget.get("BudgetLimit")))
    print("Reported actual", money(spend.get("ActualSpend")), "forecast", money(spend.get("ForecastedSpend")))
    if budget.get("CostTypes", {}).get("IncludeCredit"):
        print("This budget includes credits. Its actual spend does not measure gross credit consumption.")
    if not budget.get("CostFilters") and not budget.get("FilterExpression") and not budget.get("BillingViewArn"):
        print("This budget covers account usage across projects.")
    print("AWS reporting can lag. Budget alerts do not stop services.")
    for row in sorted(alerts, key=lambda item: (item["NotificationType"], item["Threshold"])):
        unit = {"PERCENTAGE": "%", "ABSOLUTE_VALUE": " " + budget["BudgetLimit"]["Unit"]}.get(
            row.get("ThresholdType"), " (unit omitted by AWS)")
        print(row["NotificationType"], row["ComparisonOperator"], f"{row['Threshold']:g}{unit}",
              row.get("NotificationState", "unknown"))
    if not alerts:
        print("No budget alerts reported.")


def summary(stack):
    cf = boto3.client("cloudformation", region_name=REGION)
    resource = cf.describe_stack_resource(StackName=stack, LogicalResourceId="MonthlyBudget")["StackResourceDetail"]
    plan = boto3.client("freetier", region_name="us-east-1").get_account_plan_state()
    if resource["StackId"].split(":")[4] != plan["accountId"]:
        raise SystemExit("Account plan and stack belong to different accounts.")
    budgets = boto3.client("budgets", region_name="us-east-1")
    scope = dict(AccountId=plan["accountId"], BudgetName=resource["PhysicalResourceId"])
    budget = budgets.describe_budget(**scope)["Budget"]
    alerts = budgets.describe_notifications_for_budget(**scope)
    if alerts.get("NextToken"):
        raise SystemExit("Unexpected number of notifications on the stack budget.")
    show(plan, budget, alerts.get("Notifications", []))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack", default="orderflow")
    summary(parser.parse_args().stack)
