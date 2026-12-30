FROM nginx/nginx-unprivileged:1.30-alpine

USER root
RUN apk upgrade --no-cache
USER 101

COPY nginx.conf /etc/nginx/nginx.conf

EXPOSE 8080