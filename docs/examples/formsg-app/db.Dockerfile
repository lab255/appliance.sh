FROM mongo:7
# FormSG needs a replica set, and a packaged app starts its image as is, so
# the start command and first-time setup live here. Runs as any user.
COPY appliance/db.sh /db.sh
ENV HOME=/tmp
ENTRYPOINT ["sh", "/db.sh"]
