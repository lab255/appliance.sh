# FormSG as an Appliance app

Packages [FormSG](https://github.com/opengovsg/FormSG) as one app with three services: the web server, its MongoDB database, and a mail inbox where sign-in codes arrive. It is a worked example for trying FormSG out, not a production setup: the settings are FormSG's public development values, and file uploads and Singpass are left out.

Everything builds inside the VM from [`formsg.workspace.json`](../formsg.workspace.json), so this computer needs no Docker.

1. Copy these files into the project, as `appliance.json` and `appliance/`.
2. In the project (`appliance workspace shell formsg`), join FormSG's own two Dockerfiles and the part added for Appliance:

   ```sh
   {
     sed '/^# syntax/d' Dockerfile.base
     sed -e '/^# syntax/d' -e '/_BASE_IMAGE=/d' \
       -e 's/\${BUILD_BASE_IMAGE}/build-base/' -e 's/\${RUNTIME_BASE_IMAGE}/runtime-base/' Dockerfile.production
     cat appliance/web.append.Dockerfile
   } > appliance/web.Dockerfile
   ```

3. On this computer:

   ```sh
   appliance workspace package formsg \
     --build web=.#appliance/web.Dockerfile --build db=.#appliance/db.Dockerfile \
     --image mail=maildev/maildev:latest
   ```

New forms ask Google for a captcha, which needs keys this example does not have. Turn the captcha off in a form's settings before sharing it.
