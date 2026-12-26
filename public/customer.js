const T = window.Tomato;
const tokenKey = "tomato.customer.token";
let token = sessionStorage.getItem(tokenKey) || "";
let registerMode = false;
let me;
let map;
let restaurants = [];
let selectedRestaurant;
let menuItems = [];
let cart = new Map();
let deliveryPoint;
let currentOrderId = new URLSearchParams(window.location.search).get("orderId") || "";
let trackingAbort;
let restaurantMarkers = [];
let orderMarkers = [];
let deliveryMarker;
let menuPollTimer;
let restaurantPollTimer;
let checkoutIdempotencyKey = "";
let checkoutRequestFingerprint = "";

const $ = (id) => document.getElementById(id);

function toast(message) {
    const el = $("toast"); el.textContent = message; el.classList.remove("hidden");
    clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.add("hidden"), 3500);
}

function showApp(user) {
    me = user;
    $("auth").classList.add("hidden"); $("app").classList.remove("hidden"); $("logout").classList.remove("hidden");
    document.querySelector(".nav-links")?.classList.add("hidden");
    $("accountName").textContent = user.name;
    loadRestaurants();
    restaurantPollTimer = setInterval(loadRestaurants, 15000);
    menuPollTimer = setInterval(() => {
        if (selectedRestaurant) refreshSelectedMenu(true).catch((error) => toast(error.message));
    }, 4000);
    if (currentOrderId) attachTracking(currentOrderId);
}

function showDeliveryMap() {
    $("customerMapCard").classList.remove("hidden");
    if (!map) {
        map = T.makeMap("customerMap", [25.5941,85.1376], 12, selectMapPoint);
        renderRestaurantMarkers();
    }
    setTimeout(() => map.invalidateSize(), 0);
}

async function validateSession() {
    if (!token) return;
    try {
        const response = await T.request("/api/auth/me", { token });
        if (response.user.role !== "CUSTOMER") throw new Error("Use a customer account on this page");
        showApp(response.user);
    } catch (error) { sessionStorage.removeItem(tokenKey); token = ""; T.setMessage($("authMessage"), error.message, true); }
}

$("toggleAuth").addEventListener("click", () => {
    registerMode = !registerMode;
    $("nameField").classList.toggle("hidden", !registerMode);
    $("authTitle").textContent = registerMode ? "Create your account" : "Sign in to order";
    $("authSubmit").textContent = registerMode ? "Create account" : "Sign in";
    $("authSwitchText").textContent = registerMode ? "Already have an account?" : "New to Tomato Live?";
    $("toggleAuth").textContent = registerMode ? "Sign in" : "Create account";
});

$("authForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
        const payload = { email: $("email").value.trim(), password: $("password").value };
        if (registerMode) payload.name = $("name").value.trim();
        const response = await T.request(registerMode ? "/api/auth/register" : "/api/auth/login", { method: "POST", body: payload });
        if (response.user.role !== "CUSTOMER") throw new Error("This account is not a customer account");
        token = response.token; sessionStorage.setItem(tokenKey, token); showApp(response.user);
    } catch (error) { T.setMessage($("authMessage"), error.message, true); }
});

$("logout").addEventListener("click", () => {
    token = ""; sessionStorage.removeItem(tokenKey); trackingAbort?.abort(); clearInterval(menuPollTimer); clearInterval(restaurantPollTimer); window.location.reload();
});

function renderRestaurantMarkers() {
    restaurantMarkers.forEach((marker) => map.removeLayer(marker)); restaurantMarkers = [];
    for (const restaurant of restaurants) {
        if (restaurant.lat == null || restaurant.lng == null) continue;
        const marker = T.marker(map, { lat: restaurant.lat, lng: restaurant.lng }, restaurant.name, "#e89b31");
        marker?.on("click", () => selectRestaurant(restaurant));
        if (marker) restaurantMarkers.push(marker);
    }
    if (deliveryMarker) map.removeLayer(deliveryMarker);
    deliveryMarker = deliveryPoint ? T.marker(map, deliveryPoint, deliveryPoint.label, "#db5b4d") : null;
}

async function loadRestaurants() {
    try {
        const result = await T.request("/api/restaurants"); restaurants = result.restaurants || [];
        $("restaurants").replaceChildren();
        if (!restaurants.length) { $("restaurants").innerHTML = '<div class="empty">No verified restaurants are available yet.</div>'; return; }
        for (const restaurant of restaurants) {
            const card = document.createElement("button"); card.type = "button";
            card.className = `restaurant-choice${selectedRestaurant?.id === restaurant.id ? " selected" : ""}`;
            const name = document.createElement("strong"); name.textContent = restaurant.name;
            const address = document.createElement("div"); address.className = "subtle"; address.textContent = restaurant.address;
            const menu = document.createElement("div"); menu.className = "subtle"; menu.textContent = restaurant.hasMenu ? "Menu available · approved" : "No available menu items";
            card.append(name,address,menu); card.addEventListener("click", () => selectRestaurant(restaurant)); $("restaurants").append(card);
        }
        if (map) renderRestaurantMarkers();
    } catch (error) { toast(error.message); }
}

async function selectRestaurant(restaurant) {
    selectedRestaurant = restaurant; cart.clear(); renderCart();
    $("menuTitle").textContent = `${restaurant.name} menu`;
    try {
        await refreshSelectedMenu(false);
        if (map && restaurant.lat != null && restaurant.lng != null) map.setView([restaurant.lat,restaurant.lng],15);
    } catch (error) { toast(error.message); }
}

async function refreshSelectedMenu(silent = true) {
    if (!selectedRestaurant) return;
    const result = await T.request(`/api/restaurants/${encodeURIComponent(selectedRestaurant.id)}/menu`);
    const nextItems = result.items || [];
    const changed = JSON.stringify(menuItems) !== JSON.stringify(nextItems);
    if (!changed && silent) return;
    const available = new Map(nextItems.map((item) => [item.id, item]));
    for (const [id, line] of cart) {
        const latest = available.get(id);
        if (latest) line.item = latest;
        else cart.delete(id);
    }
    menuItems = nextItems;
    renderMenu();
    renderCart();
    if (changed && silent) toast("Restaurant menu updated.");
}

function renderMenu() {
    $("menu").replaceChildren();
    if (!menuItems.length) { $("menu").innerHTML='<div class="empty">No available items at this restaurant.</div>'; return; }
    for (const item of menuItems) {
        const row=document.createElement("div");row.className="menu-item row";
        const info=document.createElement("div");const name=document.createElement("strong");name.textContent=item.name;
        const description=document.createElement("div");description.className="subtle";description.textContent=item.description||"Freshly prepared";
        const price=document.createElement("div");price.className="subtle";price.textContent=T.money(item.price);info.append(name,description,price);
        const add=document.createElement("button");add.type="button";add.className="button secondary small";add.textContent="Add";add.addEventListener("click",()=>addToCart(item));row.append(info,add);$("menu").append(row);
    }
}

function addToCart(item) {
    const current=cart.get(item.id);cart.set(item.id,{item,quantity:(current?.quantity||0)+1});renderCart();
}

function renderCart() {
    const root=$("cart");root.replaceChildren();
    if (!cart.size) { root.innerHTML='<div class="empty">Your cart is empty.</div>'; $("cartTotal").classList.add("hidden"); $("checkout").disabled=true; return; }
    let total=0;
    for (const [id,line] of cart) {
        total+=Number(line.item.price)*line.quantity;
        const row=document.createElement("div");row.className="cart-line";
        const name=document.createElement("span");name.textContent=line.item.name;
        const qty=document.createElement("span");qty.className="qty";
        const minus=document.createElement("button");minus.type="button";minus.textContent="−";minus.addEventListener("click",()=>{if(line.quantity<=1)cart.delete(id);else line.quantity--;renderCart()});
        const count=document.createElement("span");count.textContent=String(line.quantity);
        const plus=document.createElement("button");plus.type="button";plus.textContent="+";plus.addEventListener("click",()=>{line.quantity++;renderCart()});qty.append(minus,count,plus);
        const price=document.createElement("span");price.textContent=T.money(Number(line.item.price)*line.quantity);row.append(name,qty,price);root.append(row);
    }
    $("cartTotal").innerHTML=`<span>Total</span><span>${T.money(total)}</span>`;$("cartTotal").classList.remove("hidden");
    $("checkout").disabled=!deliveryPoint;
}

function selectMapPoint(point) {
    deliveryPoint={lat:Number(point.lat.toFixed(6)),lng:Number(point.lng.toFixed(6)),label:`Map pin ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`};
    $("selectedAddress").textContent=deliveryPoint.label;$("selectedAddress").classList.remove("hidden");
    renderRestaurantMarkers();renderCart();
}

$("searchAddress").addEventListener("click",async()=>{
    const query=$("addressQuery").value.trim();if(query.length<3)return T.setMessage($("checkoutMessage"),"Enter at least three characters for address search.",true);
    const resultRoot=$("addressResults");resultRoot.replaceChildren();
    try {
        const results=await T.searchAddress(query);
        if(!results.length){resultRoot.innerHTML='<div class="empty">No matching places found.</div>';return;}
        for(const place of results){const button=document.createElement("button");button.type="button";button.className="search-result";button.textContent=place.label;button.addEventListener("click",()=>{showDeliveryMap();deliveryPoint={lat:place.lat,lng:place.lng,label:place.label};$("selectedAddress").textContent=place.label;$("selectedAddress").classList.remove("hidden");map.setView([place.lat,place.lng],16);renderRestaurantMarkers();renderCart();resultRoot.replaceChildren()});resultRoot.append(button)}
    }catch(error){T.setMessage($("checkoutMessage"),error.message,true)}
});

$("useLocation").addEventListener("click",()=>{
    showDeliveryMap();
    if(!navigator.geolocation)return T.setMessage($("checkoutMessage"),"This browser does not provide location access.",true);
    navigator.geolocation.getCurrentPosition((position)=>selectMapPoint({lat:position.coords.latitude,lng:position.coords.longitude}),error=>T.setMessage($("checkoutMessage"),error.message,true),{enableHighAccuracy:true,timeout:12000});
});

$("openDeliveryMap").addEventListener("click",showDeliveryMap);

$("checkout").addEventListener("click",async()=>{
    if(!selectedRestaurant||!cart.size||!deliveryPoint)return;
    $("checkout").disabled=true;let checkoutStage="creating order";T.setMessage($("checkoutMessage"),"Creating your order…");
    try {
        const payload={restaurant_id:selectedRestaurant.id,items:[...cart].map(([menu_item_id,line])=>({menu_item_id,quantity:line.quantity})),delivery_address:deliveryPoint.label,delivery_lat:deliveryPoint.lat,delivery_lng:deliveryPoint.lng};
        const fingerprint=JSON.stringify(payload);
        if(!checkoutIdempotencyKey||checkoutRequestFingerprint!==fingerprint){checkoutIdempotencyKey=crypto.randomUUID();checkoutRequestFingerprint=fingerprint}
        const created=await T.request("/api/orders",{token,method:"POST",headers:{"Idempotency-Key":checkoutIdempotencyKey},body:payload});
        currentOrderId=created.order.id;
        checkoutStage="confirming payment";T.setMessage($("checkoutMessage"),"Confirming mock payment…");
        await T.request("/api/payments/mock/confirm",{token,method:"POST",body:{order_id:currentOrderId}});
        checkoutIdempotencyKey="";checkoutRequestFingerprint="";cart.clear();renderCart();$("orderStatus").classList.remove("empty");
        T.setMessage($("checkoutMessage"),`Order ${currentOrderId.slice(0,8)} placed and paid. Waiting for the restaurant.`);
        $("refreshOrder").classList.remove("hidden");toast("Order placed. You can follow its progress below.");
        try { await attachTracking(currentOrderId); }
        catch (trackingError) { T.setMessage($("checkoutMessage"),`Order is paid and sent to the restaurant. Live tracking could not load: ${trackingError.message}`,true); }
    }catch(error){T.setMessage($("checkoutMessage"),`Checkout stopped while ${checkoutStage}: ${error.message}`,true);$("checkout").disabled=false}
});

async function loadTracking(orderId) {
    showDeliveryMap();
    const snapshot=await T.request(`/api/orders/${encodeURIComponent(orderId)}/tracking`,{token});
    const root=$("orderStatus");root.classList.remove("empty");root.replaceChildren();
    const title=document.createElement("strong");title.textContent=`Order ${snapshot.order_id.slice(0,8)} · ${T.statusLabel(snapshot.status)}`;
    const detail=document.createElement("div");detail.className="subtle";detail.textContent=snapshot.assignment?.rider?.name?`Rider: ${snapshot.assignment.rider.name}`:"Waiting for restaurant and rider updates";
    root.append(title,detail);
    const metrics=$("trackingMetrics");metrics.classList.remove("hidden");metrics.replaceChildren();
    const metric=(label,value)=>{const card=document.createElement("div");card.className="metric";const small=document.createElement("small");small.textContent=label;const strong=document.createElement("strong");strong.textContent=value;card.append(small,strong);metrics.append(card)};
    metric("Order status",T.statusLabel(snapshot.status));metric("Distance",snapshot.distance_meters==null?"Waiting for rider":`${(snapshot.distance_meters/1000).toFixed(1)} km`);metric("ETA",snapshot.eta_minutes==null?"—":`~${snapshot.eta_minutes} min`);
    orderMarkers.forEach(marker=>map.removeLayer(marker));orderMarkers=[];
    const points=[snapshot.map.pickup,snapshot.map.dropoff,snapshot.map.rider].filter(Boolean);
    for(const [i,p]of points.entries()){const marker=T.marker(map,p,p.label,["#e89b31","#db5b4d","#2d83cb"][i]);if(marker)orderMarkers.push(marker)}
    if(points.length===1)map.setView([points[0].lat,points[0].lng],15);if(points.length>1)map.fitBounds(L.latLngBounds(points.map(p=>[p.lat,p.lng])).pad(.15));
}

async function attachTracking(orderId) {
    trackingAbort?.abort();currentOrderId=orderId;$("refreshOrder").classList.remove("hidden");
    await loadTracking(orderId);
    trackingAbort=new AbortController();
    T.streamOrder(orderId,token,async(name)=>{if(["snapshot","assignment.created","rider.location","order.status"].includes(name)){await loadTracking(orderId);if(name==="order.status")toast("Order status updated.")}},trackingAbort.signal).catch(error=>{if(!trackingAbort.signal.aborted)T.setMessage($("checkoutMessage"),error.message,true)});
}

$("refreshOrder").addEventListener("click",()=>currentOrderId&&loadTracking(currentOrderId).catch(error=>toast(error.message)));
$("refreshRestaurants").addEventListener("click",loadRestaurants);
validateSession();
