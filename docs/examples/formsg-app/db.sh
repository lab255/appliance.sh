#!/bin/sh
(
  until mongosh --quiet --eval 'db.adminCommand("ping").ok' >/dev/null 2>&1; do sleep 1; done
  mongosh --quiet --eval '
    try { rs.status() } catch { rs.initiate({ _id: "rs0", members: [{ _id: 0, host: "127.0.0.1:27017" }] }) }
    while (!db.hello().isWritablePrimary) sleep(200)
    db.getSiblingDB("formsg").agencies.updateOne(
      { shortName: "govtech" },
      { $setOnInsert: {
        shortName: "govtech", fullName: "Government Technology Agency",
        logo: "https://s3-ap-southeast-1.amazonaws.com/agency-logo.form.sg/govtech.jpg",
        emailDomain: ["tech.gov.sg", "data.gov.sg", "form.sg", "open.gov.sg"] } },
      { upsert: true })'
) &
exec mongod --replSet rs0 --bind_ip 127.0.0.1 --dbpath /data/db --wiredTigerCacheSizeGB 0.25 --quiet
