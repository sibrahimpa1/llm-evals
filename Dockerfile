FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt pyproject.toml ./
RUN pip install --no-cache-dir -r requirements.txt \
 && useradd --system --uid 10001 --no-create-home plumbline \
 && mkdir -p /app/var && chown plumbline /app/var
COPY evalkit ./evalkit
COPY data ./data
COPY baselines ./baselines
ENV PLUMBLINE_SERVICE=1 PLUMBLINE_DB=/app/var/service.db PYTHONDONTWRITEBYTECODE=1
USER plumbline
VOLUME /app/var
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/ready', timeout=4)"]
CMD ["uvicorn", "evalkit.api:app", "--host", "0.0.0.0", "--port", "8000", "--timeout-graceful-shutdown", "20", "--no-server-header"]
