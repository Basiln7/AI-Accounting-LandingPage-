Add to /etc/mongod.conf (MongoDB on the same VPS), then: sudo systemctl restart mongod

    net:
      port: 27017
      bindIp: 127.0.0.1        # never expose MongoDB to the internet
    security:
      authorization: enabled   # every connection needs a user and password
