"""Validate cost output without querying billing or keeping live account amounts."""
import io
from contextlib import redirect_stdout
from datetime import datetime, timezone
from unittest import TestCase

from cost import show


class Cost(TestCase):
    def test_distinguishes_credit_from_net_spending_and_an_absent_forecast(self):
        plan = dict(accountId="private", accountPlanStatus="ACTIVE", accountPlanType="FREE",
                    accountPlanRemainingCredits={"amount":"27.089", "unit":"USD"},
                    accountPlanExpirationDate=datetime(2027, 1, 8, tzinfo=timezone.utc))
        budget = dict(BudgetName="private", TimeUnit="MONTHLY", BudgetType="COST",
                      BudgetLimit=dict(Unit="USD", Amount="30"), CostTypes={"IncludeCredit": True},
                      CalculatedSpend=dict(ActualSpend=dict(Unit="USD", Amount="0")))
        with redirect_stdout(io.StringIO()) as out:
            show(plan, budget, [dict(NotificationType="ACTUAL", ComparisonOperator="GREATER_THAN", Threshold=80,
                                     ThresholdType="PERCENTAGE", NotificationState="OK")])
        text = out.getvalue()
        for message in ["USD 27.09", "2027-01-08", "actual USD 0.00 forecast unavailable", "includes credits",
                        "across projects", "80% OK"]:
            self.assertIn(message, text)
        self.assertNotIn("private", text)

    def test_never_invents_credits_or_notification_threshold_units(self):
        plan = dict(accountPlanStatus="ACTIVE", accountPlanType="PAID")
        budget = dict(TimeUnit="MONTHLY", BudgetType="COST", CostFilters={"TagKeyValue": ["project"]},
                      BudgetLimit=dict(Unit="USD", Amount="30"))
        with redirect_stdout(io.StringIO()) as out:
            show(plan, budget, [dict(NotificationType="FORECASTED", ComparisonOperator="GREATER_THAN", Threshold=100)])
        self.assertIn("credits unavailable", out.getvalue())
        self.assertIn("100 (unit omitted by AWS)", out.getvalue())
        self.assertNotIn("across projects", out.getvalue())
