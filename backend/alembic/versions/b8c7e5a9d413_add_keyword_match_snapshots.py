"""Save recent keyword matches for the dashboard."""

import sqlalchemy as sa
from alembic import op

revision = "b8c7e5a9d413"
down_revision = "f64a3cc937e1"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "keyword_digest_state",
        sa.Column("matches", sa.JSON(), nullable=False, server_default="[]"),
    )


def downgrade() -> None:
    op.drop_column("keyword_digest_state", "matches")
