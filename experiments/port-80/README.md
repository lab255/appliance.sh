# Experiment: port 80 on Windows and Linux

Throwaway. Not product code and not for merging.

Question: can `http://<name>.appliance.localhost`, without a port number, be safe and dependable on Windows and Linux?

- `src/`: one small program with everything under test: listeners with different socket options, a prototype gateway, the check that the gateway is ours, a Linux broker for systemd, and impostors that attack them.
- `ci/linux.sh`, `ci/windows.ps1`: the tests. They add users and change system settings, so run them only on a throwaway machine.
- `.github/workflows/spike-port-80.yml`: runs both on hosted runners.

Every finding is a line `RESULT|PASS, FAIL, INFO or NOT TESTED|area|what|observed`. A job is green when its probe ran to the end, whatever it found: read the table, not the colour. The conclusions are in the pull request.
