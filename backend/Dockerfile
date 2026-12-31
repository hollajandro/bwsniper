FROM python:3.11.15-slim-bookworm

# --- system deps -----------------------------------------------------------
RUN apt-get update && apt-get install -y --no-install-recommends \
        curl \
    && rm -rf /var/lib/apt/lists/*

# --- non-root user ---------------------------------------------------------
RUN useradd --create-home --shell /bin/bash app

WORKDIR /backend

# --- Python deps (own layer for cache efficiency) --------------------------
COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip \
 && pip install --no-cache-dir -r requirements.txt

# --- application code ------------------------------------------------------
COPY . .

# Data directory is typically a mounted volume; create it so the container
# still starts even without a volume attached.
RUN mkdir -p data && chown -R app:app /backend

USER app

EXPOSE 8000

# Auction workers are process-local. Run only one backend process.
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "1"]
