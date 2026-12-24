
# Added for Appliance: the test keys FormSG's local setup uses, and its own
# address, which is only known once the app is installed.
COPY apps/backend/__tests__/setup /opt/formsg/apps/backend/__tests__/setup
WORKDIR /opt/formsg/apps/backend
CMD [ "sh", "-c", "export APP_URL=$APPLIANCE_PUBLIC_WEB_URL FE_APP_URL=$APPLIANCE_PUBLIC_WEB_URL; exec node -r dotenv/config dist/src/app/server.js" ]
