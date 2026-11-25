# Doctor Room TV display: React page + ASP.NET Core server in one image.
# Build stages run on the build machine's own chip; the output is chip-independent,
# so `--platform linux/amd64` on an Apple Mac is fast and only the runtime layer changes.

# ---- 1. Web page (writes ../server/wwwroot) ----
FROM --platform=$BUILDPLATFORM node:24-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- 2. Server ----
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0 AS server
WORKDIR /src
COPY server/DoctorTv.csproj server/
RUN dotnet restore server/DoctorTv.csproj
COPY server/ server/
COPY --from=web /src/server/wwwroot server/wwwroot
RUN dotnet publish server/DoctorTv.csproj -c Release -o /app --no-restore -p:UseAppHost=false

# ---- 3. Runtime: small, no shell, non-root (OpenShift's random user also works) ----
FROM mcr.microsoft.com/dotnet/aspnet:10.0-noble-chiseled
WORKDIR /app
COPY --from=server /app ./
ENV ASPNETCORE_HTTP_PORTS=8080 \
    DOTNET_EnableDiagnostics=0
EXPOSE 8080
USER $APP_UID
ENTRYPOINT ["dotnet", "DoctorTv.dll"]
