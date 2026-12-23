FROM node:24-alpine

WORKDIR /app

COPY package*.json ./

RUN npm ci

COPY . .

# Prisma config requires a URL while generating the client; generation does not connect.
ARG DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tomato_live
RUN npx prisma generate

EXPOSE 5000

CMD ["npm", "run", "dev"]
