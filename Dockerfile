FROM mcr.microsoft.com/playwright:v1.48.0-jammy

WORKDIR /app
COPY package*.json ./
RUN npm install && npx playwright install chromium
COPY . .

EXPOSE 3100
CMD ["node", "server.js"]
