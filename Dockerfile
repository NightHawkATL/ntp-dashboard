FROM python:3.13.18-alpine3.23

WORKDIR /app

# 1. Install the default local runtime tools
ARG INSTALL_GPSD_CLIENTS=false
RUN set -eux; \
        apk upgrade --no-cache; \
        apk add --no-cache chrony; \
        if [ "$INSTALL_GPSD_CLIENTS" = "true" ]; then \
                apk add --no-cache gpsd-clients; \
        fi
RUN apk upgrade --no-cache musl && apk add --no-cache \
        gnutls=3.8.14-r0 \
        p11-kit=0.26.2-r0 \
        expat=2.11.0-r0 \
        libcrypto3=3.5.10-r0 \
        libssl3=3.5.10-r0 \
        brotli-libs=1.2.1-r0 \
        zlib=1.4-r0 \
        libffi

# 2. Download Tailwind CSS locally
RUN mkdir -p /app/static && wget -q https://cdn.tailwindcss.com/ -O /app/static/tailwindcss.js

# 3. Install Python requirements
COPY requirements.txt .
RUN apk add --no-cache --virtual .build-deps build-base libffi-dev openssl-dev=3.5.10-r0 python3-dev \
    && pip install --no-cache-dir --upgrade "pip==26.3" \
    && pip install --no-cache-dir -r requirements.txt \
    && apk del --no-network .build-deps

# 4. Copy the app files (.dockerignore will block the junk automatically)
COPY . .

# Set version last so dependency layers are not invalidated on version changes
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}

# Match your custom port
EXPOSE 55234

CMD ["python", "app.py"]
