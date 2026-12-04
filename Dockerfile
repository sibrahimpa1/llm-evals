FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml ./
COPY evalkit ./evalkit
COPY data ./data
COPY baselines ./baselines
RUN pip install --no-cache-dir ".[service]"
ENV PLUMBLINE_SERVICE=1 PLUMBLINE_DB=/app/var/service.db
RUN mkdir -p /app/var
EXPOSE 8000
CMD ["uvicorn", "evalkit.api:app", "--host", "0.0.0.0", "--port", "8000"]
