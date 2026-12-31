"""Store keyword digest start times and delivery history.

Revision ID: f64a3cc937e1
Revises: d8e7f6a5b4c3
"""

import sqlalchemy as sa
from alembic import op

revision = "f64a3cc937e1"
down_revision = "d8e7f6a5b4c3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "keyword_digest_state",
        sa.Column(
            "user_id",
            sa.String(36),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("started_at", sa.Float(), nullable=False),
        sa.Column("delivered", sa.JSON(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("keyword_digest_state")
