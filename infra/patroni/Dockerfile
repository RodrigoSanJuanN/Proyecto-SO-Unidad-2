# PostgreSQL 15 + Patroni (orquestador de alta disponibilidad / failover automático)
# Se fija bookworm (Debian 12, Python 3.11): el tag `15` ya apunta a trixie
# (Python 3.13), para el que psycopg2-binary 2.9.9 no publica wheel.
FROM postgres:15-bookworm

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv curl ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/patroni \
 && /opt/patroni/bin/pip install --no-cache-dir 'patroni[etcd3]==3.3.2' 'psycopg2-binary==2.9.9'

COPY patroni.yml /etc/patroni/patroni.yml
COPY post-bootstrap.sh /usr/local/bin/post-bootstrap.sh

RUN sed -i 's/\r$//' /usr/local/bin/post-bootstrap.sh /etc/patroni/patroni.yml \
 && chmod +x /usr/local/bin/post-bootstrap.sh \
 && mkdir -p /var/lib/postgresql/data /var/run/postgresql \
 && chown -R postgres:postgres /var/lib/postgresql /var/run/postgresql /etc/patroni

USER postgres
EXPOSE 5432 8008
ENTRYPOINT ["/opt/patroni/bin/patroni"]
CMD ["/etc/patroni/patroni.yml"]
