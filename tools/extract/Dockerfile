# Image to run tools/extract/extract.sh without installing mono, UnityPy and bun
# locally. See the Docker section in tools/extract/README.md for usage.

FROM oven/bun:1 AS bun

# .NET SDK, to install ilspycmd (extract.sh decompiles the game's
# Assembly-CSharp.dll with it, for the IC10 operand patterns).
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS dotnet-sdk
# The apphost shipped in the tool package is not executable for others.
RUN dotnet tool install --tool-path /opt/ilspy ilspycmd \
    && find /opt/ilspy -type f -name ilspycmd -exec chmod +x {} \;

# .NET runtime, to run the ilspycmd tool.
FROM mcr.microsoft.com/dotnet/runtime:10.0 AS dotnet-runtime

# Debian trixie, not bookworm: the ilspycmd apphost needs glibc >= 2.38.
FROM debian:trixie-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates curl unzip mono-complete python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*

# extract.sh needs Mono.Cecil 0.11, which Debian does not package; take it from NuGet.
RUN curl -fsSL -o /tmp/cecil.zip https://api.nuget.org/v3-flatcontainer/mono.cecil/0.11.5/mono.cecil.0.11.5.nupkg \
    && unzip -q /tmp/cecil.zip 'lib/net40/*' -d /tmp/cecil \
    && mkdir /opt/cecil \
    && cp /tmp/cecil/lib/net40/Mono.Cecil.dll /opt/cecil/ \
    && rm -rf /tmp/cecil /tmp/cecil.zip

# UnityPy and TypeTreeGeneratorAPI, the same packages extract.sh installs into a venv.
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir UnityPy TypeTreeGeneratorAPI

# ilspycmd (tool shim and assemblies) and the .NET runtime it runs on.
COPY --from=dotnet-sdk /opt/ilspy /opt/ilspy
COPY --from=dotnet-runtime /usr/share/dotnet /usr/share/dotnet
ENV DOTNET_ROOT=/usr/share/dotnet
ENV PATH=/opt/ilspy:$PATH

COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY entrypoint.sh /usr/local/bin/solder-extract-entrypoint

WORKDIR /work
ENTRYPOINT ["solder-extract-entrypoint"]
