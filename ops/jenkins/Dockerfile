ARG JRE
ARG NGINX
FROM ${JRE} AS app
COPY server.jar /opt/plm/server.jar
USER 10001:10001
ENTRYPOINT ["java","-jar","/opt/plm/server.jar"]

FROM ${NGINX} AS web
COPY web/ /site/
COPY slot.conf /etc/nginx/nginx.conf
ENTRYPOINT ["nginx","-g","daemon off;"]
