#!/bin/sh
# Runs once, on first start of an empty PostgreSQL volume.
# Creates one database and one non-superuser role per environment.
set -eu

create() {
  env="$1"; password="$2"
  psql -v ON_ERROR_STOP=1 -U postgres \
    -v role="impulse_${env}" -v db="impulse_${env}" -v pw="$password" <<'SQL'
CREATE ROLE :"role" LOGIN PASSWORD :'pw';
CREATE DATABASE :"db" OWNER :"role";
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
SQL
}

create dev  "$DEV_DB_PASSWORD"
create uat  "$UAT_DB_PASSWORD"
create prod "$PROD_DB_PASSWORD"
