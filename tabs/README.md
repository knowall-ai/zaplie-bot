# Getting Started with Zaplie React App

This project was bootstrapped with [Create React App](https://github.com/facebook/create-react-app).

## Proxy

In development the React dev server (port 3000) forwards `/api` to the Express backend (port 5000), so the browser makes same-origin calls. `src/setupProxy.js` does this with `http-proxy-middleware`, which `npm ci` installs at the version in `package.json`. `webpack-dev-server` brings its own older copy; leave it alone.

## SSO Authentication

Sign-in uses the **Zaplie** app registration (`AAD_APP_CLIENT_ID`), not the bot's.

`teamsapp provision` registers the redirect URIs for the Teams tabs (`aad.manifest.json`). To open the portal in a browser at `http://localhost:3000` as well:

1. Set `REACT_APP_AAD_CLIENT_ID` and `REACT_APP_TENANT_ID` in `.env.development` to the Zaplie app's client ID and your tenant ID, and the same two values as `AAD_CLIENT_ID` and `AAD_TENANT_ID` in `backend/.env`.
2. In the [Azure portal](https://portal.azure.com), open App registrations and find the Zaplie app by that client ID.
3. Under Manage, select Authentication.
4. Under Platform configurations, open **Single-page application** (or add it with **Add a platform**).
5. Add the redirect URIs `http://localhost:3000`, `http://localhost:3000/auth-end` and `http://localhost:3000/login`, and save. Use `https` instead if `.env.development.local` sets `HTTPS=true` (`teamsapp deploy --env local` writes it).

Use a development registration for this, never the production one.

## Available Scripts

In the `/tabs` directory, you can run:

```
npm ci
npm start
```

This runs the React client together with the auto-reloading development backend.
Use `npm run server` when starting the backend without file watching in a
production-style environment, or `npm run server:dev` when developing the
backend on its own. All commands require Node.js 24.

Open [http://localhost:3000](http://localhost:3000) to view it in your browser.

The page will reload when you make changes.

You may also see any lint errors in the console.

### Testing

To run the app in the interactive watch mode, run:

`npm test`

See the section about [running tests](https://facebook.github.io/create-react-app/docs/running-tests) for more information.

### Deploying

Run the following command:

`npm run build`

This builds the app for production to the `build` folder. It correctly bundles React in production mode and optimizes the build for the best performance.

The build is minified and the filenames include the hashes. Your app is ready to be deployed!

See the section about [deployment](https://facebook.github.io/create-react-app/docs/deployment) for more information.
