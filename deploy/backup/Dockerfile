# Nightly logical backups of every environment database, with optional off-site copy via rclone.
FROM postgres:17-alpine
RUN apk add --no-cache rclone tzdata
COPY impulse-backup.sh /usr/local/bin/impulse-backup
RUN chmod +x /usr/local/bin/impulse-backup
ENTRYPOINT ["impulse-backup"]
CMD ["schedule"]
