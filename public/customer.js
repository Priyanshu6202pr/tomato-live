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
let deliveryRadiusKm = 5;
let deliveryEligible = false;
let deliveryLookupId = 0;
let orderPlaced = Boolean(currentOrderId);
let currentOrderMeta;
let showingOrderExperience = Boolean(currentOrderId);
let currentOrderStatus = "";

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
    if (currentOrderId) { lockDeliveryPoint(); attachTracking(currentOrderId); }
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
        const marker = T.marker(map, { lat: restaurant.lat, lng: restaurant.lng }, restaurant.name, "restaurant");
        marker?.on("click", () => selectRestaurant(restaurant));
        if (marker) restaurantMarkers.push(marker);
    }
    if (deliveryMarker) map.removeLayer(deliveryMarker);
    deliveryMarker = deliveryPoint ? T.marker(map, deliveryPoint, deliveryPoint.label, "home") : null;
}

async function loadRestaurants() {
    try {
        const result = await T.request("/api/restaurants"); restaurants = result.restaurants || [];
        deliveryRadiusKm = Number(result.delivery_radius_km) || 5;
        if (selectedRestaurant) selectedRestaurant = restaurants.find((restaurant) => restaurant.id === selectedRestaurant.id) || selectedRestaurant;
        $("restaurants").replaceChildren();
        if (!restaurants.length) { $("restaurants").innerHTML = '<div class="empty">No verified restaurants are available yet.</div>'; return; }
        for (const restaurant of restaurants) {
            const card = document.createElement("button"); card.type = "button";
            card.className = `restaurant-choice${selectedRestaurant?.id === restaurant.id ? " selected" : ""}`;
            const avatar = document.createElement("span"); avatar.className = "restaurant-choice-avatar"; avatar.textContent = restaurant.name.slice(0, 1).toUpperCase();
            const name = document.createElement("strong"); name.textContent = restaurant.name;
            const address = document.createElement("span"); address.className = "restaurant-choice-address"; address.textContent = restaurant.address;
            const menu = document.createElement("span"); menu.className = "restaurant-choice-tag"; menu.textContent = restaurant.hasMenu ? "Verified · menu available" : "Verified · menu coming soon";
            card.append(avatar,name,address,menu); card.addEventListener("click", () => selectRestaurant(restaurant)); $("restaurants").append(card);
        }
        if (map) renderRestaurantMarkers();
        updateDeliveryAvailability();
    } catch (error) { toast(error.message); }
}

async function selectRestaurant(restaurant) {
    selectedRestaurant = restaurant; cart.clear(); renderCart();
    $("selectedRestaurantCard").classList.remove("hidden");
    $("selectedRestaurantName").textContent = restaurant.name;
    $("selectedRestaurantAddress").textContent = restaurant.address;
    $("menuTitle").textContent = `${restaurant.name} menu`;
    updateDeliveryAvailability();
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
    $("selectedMenuCount").textContent = `${menuItems.length} ${menuItems.length === 1 ? "dish" : "dishes"}`;
    renderMenu();
    renderCart();
    if (changed && silent) toast("Restaurant menu updated.");
}

function renderMenu() {
    $("menu").replaceChildren();
    if (!menuItems.length) { $("menu").innerHTML='<div class="empty">This restaurant has no available dishes right now.</div>'; return; }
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
    const itemCount=[...cart.values()].reduce((sum,line)=>sum+line.quantity,0);
    $("cartCount").textContent=`${itemCount} ${itemCount===1?"item":"items"}`;
    if (!cart.size) { root.innerHTML='<div class="empty">Your cart is empty. Add a dish to get started.</div>'; $("cartTotal").classList.add("hidden"); $("checkout").disabled=true; $("checkout").textContent="Place order · pay securely"; return; }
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
    $("checkout").disabled=orderPlaced||!deliveryPoint||!deliveryEligible;
    $("checkout").textContent=orderPlaced?"Finish your current order first":`Place order · ${T.money(total)}`;
}

function distanceKm(aLat,aLng,bLat,bLng) {
    const radians=(degrees)=>degrees*Math.PI/180;
    const dLat=radians(bLat-aLat),dLng=radians(bLng-aLng);
    const value=Math.sin(dLat/2)**2+Math.cos(radians(aLat))*Math.cos(radians(bLat))*Math.sin(dLng/2)**2;
    return 6371*2*Math.atan2(Math.sqrt(value),Math.sqrt(1-value));
}

function updateDeliveryAvailability() {
    deliveryEligible=false;
    const message=$("deliveryAreaMessage");
    message.classList.remove("error");
    if(!deliveryPoint){message.textContent="Choose a delivery point to check availability.";return}
    if(!selectedRestaurant){message.textContent="Choose a restaurant to check delivery availability.";return}
    if(selectedRestaurant.lat==null||selectedRestaurant.lng==null){message.textContent="This restaurant has no pickup location yet.";message.classList.add("error");return}
    const distance=distanceKm(selectedRestaurant.lat,selectedRestaurant.lng,deliveryPoint.lat,deliveryPoint.lng);
    if(distance>deliveryRadiusKm){
        message.textContent=`Delivery is not available in this area. Your location is ${distance.toFixed(1)} km away; the limit is ${deliveryRadiusKm} km.`;
        message.classList.add("error");
        return;
    }
    deliveryEligible=true;
    message.textContent=`Delivery is available · ${distance.toFixed(1)} km from ${selectedRestaurant.name} (up to ${deliveryRadiusKm} km).`;
}

function renderSelectedAddress() {
    const root=$("selectedAddress");
    if(!deliveryPoint){root.classList.add("hidden");root.replaceChildren();return}
    root.classList.remove("hidden");root.replaceChildren();
    const place=document.createElement("strong");place.textContent=deliveryPoint.label;
    const address=document.createElement("div");address.className="subtle";address.textContent=deliveryPoint.fullAddress;
    const coordinates=document.createElement("div");coordinates.className="subtle";coordinates.textContent=`${deliveryPoint.lat.toFixed(5)}, ${deliveryPoint.lng.toFixed(5)}`;
    root.append(place);if(deliveryPoint.fullAddress&&deliveryPoint.fullAddress!==deliveryPoint.label)root.append(address);root.append(coordinates);
}

async function setDeliveryPoint(point, place = null) {
    if(orderPlaced)return;
    const lookupId=++deliveryLookupId;
    deliveryPoint={lat:Number(point.lat.toFixed(6)),lng:Number(point.lng.toFixed(6)),label:place?.label||"Finding place name…",fullAddress:place?.full_address||""};
    showDeliveryMap();
    map.setView([deliveryPoint.lat,deliveryPoint.lng],16);
    renderSelectedAddress();
    renderRestaurantMarkers();
    updateDeliveryAvailability();
    renderCart();
    if(place)return;
    try {
        const resolved=await T.reverseAddress(deliveryPoint.lat,deliveryPoint.lng);
        if(lookupId!==deliveryLookupId||!deliveryPoint)return;
        deliveryPoint={...deliveryPoint,label:resolved.label,fullAddress:resolved.full_address};
        renderSelectedAddress();renderRestaurantMarkers();
    } catch(error) {
        if(lookupId!==deliveryLookupId)return;
        deliveryPoint.label=`Map pin near ${deliveryPoint.lat.toFixed(5)}, ${deliveryPoint.lng.toFixed(5)}`;
        renderSelectedAddress();
        if(error.message)toast(`Could not find the place name: ${error.message}`);
    }
}

function selectMapPoint(point) {
    if(orderPlaced)return;
    setDeliveryPoint(point).catch((error)=>toast(error.message));
}

function lockDeliveryPoint() {
    orderPlaced=true;
    $("addressQuery").disabled=true;
    $("searchAddress").disabled=true;
    $("openDeliveryMap").disabled=true;
    $("useLocation").disabled=true;
    $("openDeliveryMap").textContent="Delivery location locked for this order";
}

$("searchAddress").addEventListener("click",async()=>{
    const query=$("addressQuery").value.trim();if(query.length<3)return T.setMessage($("checkoutMessage"),"Enter at least three characters for address search.",true);
    const resultRoot=$("addressResults");resultRoot.replaceChildren();
    try {
        const results=await T.searchAddress(query);
        if(!results.length){resultRoot.innerHTML='<div class="empty">No matching places found.</div>';return;}
        for(const place of results){const button=document.createElement("button");button.type="button";button.className="search-result";button.textContent=place.label;button.addEventListener("click",()=>{setDeliveryPoint(place,place).catch(error=>toast(error.message));resultRoot.replaceChildren()});resultRoot.append(button)}
    }catch(error){T.setMessage($("checkoutMessage"),error.message,true)}
});

$("useLocation").addEventListener("click",()=>{
    showDeliveryMap();
    if(!navigator.geolocation)return T.setMessage($("checkoutMessage"),"This browser does not provide location access.",true);
    navigator.geolocation.getCurrentPosition((position)=>selectMapPoint({lat:position.coords.latitude,lng:position.coords.longitude}),error=>T.setMessage($("checkoutMessage"),error.message,true),{enableHighAccuracy:true,timeout:12000});
});

$("openDeliveryMap").addEventListener("click",showDeliveryMap);

$("checkout").addEventListener("click",async()=>{
    if(!selectedRestaurant||!cart.size||!deliveryPoint||!deliveryEligible)return;
    $("checkout").disabled=true;let checkoutStage="creating order";T.setMessage($("checkoutMessage"),"Creating your order…");
    try {
        const payload={restaurant_id:selectedRestaurant.id,items:[...cart].map(([menu_item_id,line])=>({menu_item_id,quantity:line.quantity})),delivery_address:deliveryPoint.fullAddress||deliveryPoint.label,delivery_lat:deliveryPoint.lat,delivery_lng:deliveryPoint.lng};
        const fingerprint=JSON.stringify(payload);
        if(!checkoutIdempotencyKey||checkoutRequestFingerprint!==fingerprint){checkoutIdempotencyKey=crypto.randomUUID();checkoutRequestFingerprint=fingerprint}
        const created=await T.request("/api/orders",{token,method:"POST",headers:{"Idempotency-Key":checkoutIdempotencyKey},body:payload});
        currentOrderId=created.order.id;
        currentOrderMeta={...created.order,restaurant:selectedRestaurant};
        showingOrderExperience=true;
        checkoutStage="confirming payment";T.setMessage($("checkoutMessage"),"Confirming mock payment…");
        await T.request("/api/payments/mock/confirm",{token,method:"POST",body:{order_id:currentOrderId}});
        checkoutIdempotencyKey="";checkoutRequestFingerprint="";cart.clear();renderCart();$("orderStatus").classList.remove("empty");
        lockDeliveryPoint();
        T.setMessage($("checkoutMessage"),`Order ${currentOrderId.slice(0,8)} placed and paid. Waiting for the restaurant.`);
        $("refreshOrder").classList.remove("hidden");toast("Order placed. You can follow its progress below.");
        try { await attachTracking(currentOrderId); }
        catch (trackingError) { T.setMessage($("checkoutMessage"),`Order is paid and sent to the restaurant. Live tracking could not load: ${trackingError.message}`,true); }
    }catch(error){T.setMessage($("checkoutMessage"),`Checkout stopped while ${checkoutStage}: ${error.message}`,true);$("checkout").disabled=false}
});

function renderOrderExperience(snapshot) {
    currentOrderStatus=snapshot.status;
    const terminal=["DELIVERED","REJECTED","CANCELLED"].includes(snapshot.status);
    orderPlaced=!terminal;
    $("orderExperience").classList.toggle("hidden",!showingOrderExperience);
    $("shopScreen").classList.toggle("hidden",showingOrderExperience);
    $("orderShortcut").classList.toggle("hidden",showingOrderExperience||!currentOrderId);
    if(showingOrderExperience){
        $("welcomeTitle").textContent="Your order, step by step";
        $("welcomeSubtitle").textContent="We’ll keep this page updated while your food is on the way.";
    }else{
        $("welcomeTitle").textContent="Find your next favourite";
        $("welcomeSubtitle").textContent="Choose a verified restaurant and explore its menu.";
        $("orderShortcutText").textContent=`${T.statusLabel(snapshot.status)} · Order ${snapshot.order_id.slice(0,8).toUpperCase()}${snapshot.eta_minutes==null?"":` · about ${snapshot.eta_minutes} min`}`;
    }
    $("returnToShop").classList.toggle("hidden",!showingOrderExperience);
    if(terminal){
        $("addressQuery").disabled=false;$("searchAddress").disabled=false;$("openDeliveryMap").disabled=false;$("useLocation").disabled=false;
        $("openDeliveryMap").textContent="Pin delivery location on map";
        renderCart();
    }

    const stageByStatus={PAYMENT_PENDING:0,PLACED:0,ACCEPTED:1,READY:2,PICKED_UP:3,DELIVERED:4,REJECTED:0,CANCELLED:0};
    const activeStage=stageByStatus[snapshot.status]??0;
    const headlines={
        PAYMENT_PENDING:"Finishing your payment",
        PLACED:"The restaurant has your order",
        ACCEPTED:"The kitchen is preparing your food",
        READY:snapshot.assignment?"Your rider is heading to the restaurant":"Your food is ready",
        PICKED_UP:"Your order is on the way",
        DELIVERED:"Delivered. Enjoy your meal!",
        REJECTED:"The restaurant couldn’t accept this order",
        CANCELLED:"This order was cancelled",
    };
    const subheads={
        PAYMENT_PENDING:"Your order is waiting for payment confirmation.",
        PLACED:"Payment confirmed · the restaurant has been notified.",
        ACCEPTED:"The restaurant accepted your order and started preparing it.",
        READY:snapshot.assignment?"A rider accepted the delivery and is heading to the restaurant.":"The restaurant marked your food ready. We’re finding a nearby rider.",
        PICKED_UP:"Your rider has picked up the order and is heading to you.",
        DELIVERED:"Your delivery is complete.",
        REJECTED:"Please contact support if you need help with the payment.",
        CANCELLED:"This order is no longer active.",
    };
    $("orderHeadline").textContent=headlines[snapshot.status]||"Order update";
    $("orderSubheadline").textContent=[currentOrderMeta?.restaurant?.name,currentOrderMeta?.items?.length?`${currentOrderMeta.items.length} dish types`:"",currentOrderMeta?.total!=null?T.money(currentOrderMeta.total):""].filter(Boolean).join(" · ")||subheads[snapshot.status]||"Your order status has changed.";
    $("orderNumber").textContent=`ORDER · ${snapshot.order_id.slice(0,8).toUpperCase()}`;

    const timeline=$("orderTimeline");timeline.replaceChildren();
    const steps=["Order placed","Restaurant accepted","Food ready","Rider picked up","Delivered"];
    const stepIcons=["✓","🍳","🥡","🏍️","✓"];
    for(let i=0;i<steps.length;i++){
        const item=document.createElement("li");
        const complete=snapshot.status==="DELIVERED"||i<activeStage;
        item.className=`order-step${!terminal&&complete?" complete":""}${!terminal&&!complete&&i===activeStage?" active":""}${terminal?" paused":""}`;
        const icon=document.createElement("span");icon.className="order-step-icon";icon.textContent=stepIcons[i];
        const label=document.createElement("span");label.textContent=steps[i];
        item.append(icon,label);timeline.append(item);
    }

    const riderCard=$("orderRiderCard");riderCard.replaceChildren();
    if(snapshot.assignment?.rider){
        riderCard.classList.remove("hidden");
        const avatar=document.createElement("span");avatar.className="rider-avatar";avatar.textContent="🏍️";
        const copy=document.createElement("div");copy.className="rider-copy";
        const label=document.createElement("span");label.className="eyebrow";label.textContent="YOUR DELIVERY PARTNER";
        const name=document.createElement("strong");name.textContent=snapshot.assignment.rider.name;
        const status=document.createElement("span");status.className="subtle";status.textContent=snapshot.status==="PICKED_UP"?"On the way to your address":"Assigned to your order";
        copy.append(label,name,status);
        const mapHint=document.createElement("span");mapHint.className="rider-map-hint";mapHint.textContent="Live map below";
        riderCard.append(avatar,copy,mapHint);
    }else{
        riderCard.classList.toggle("hidden",snapshot.status!=="READY");
        if(snapshot.status==="READY")riderCard.textContent="Finding an available rider near the restaurant…";
    }

    const metrics=$("trackingMetrics");metrics.classList.remove("hidden");metrics.replaceChildren();
    const metric=(label,value)=>{const card=document.createElement("div");card.className="metric";const small=document.createElement("small");small.textContent=label;const strong=document.createElement("strong");strong.textContent=value;card.append(small,strong);metrics.append(card)};
    metric("Order status",T.statusLabel(snapshot.status));
    metric("Distance to you",snapshot.distance_meters==null?"Waiting for rider GPS":`${(snapshot.distance_meters/1000).toFixed(1)} km`);
    metric("Estimated arrival",snapshot.eta_minutes==null?"Updating after pickup":"~"+snapshot.eta_minutes+" min");
    $("orderStatus").textContent=subheads[snapshot.status]||"We’ll update this page when the order changes.";
}

async function loadTracking(orderId) {
    const snapshot=await T.request(`/api/orders/${encodeURIComponent(orderId)}/tracking`,{token});
    orderPlaced=true;
    renderOrderExperience(snapshot);
    if(snapshot.assignment&&showingOrderExperience)showDeliveryMap();
    else $("customerMapCard").classList.add("hidden");
    if(map){
        orderMarkers.forEach(marker=>map.removeLayer(marker));orderMarkers=[];
        const points=[snapshot.map.pickup,snapshot.map.dropoff,snapshot.map.rider].filter(Boolean);
        for(const [i,p]of points.entries()){const marker=T.marker(map,p,p.label,["restaurant","home","rider"][i]);if(marker)orderMarkers.push(marker)}
        if(points.length===1)map.setView([points[0].lat,points[0].lng],15);if(points.length>1)map.fitBounds(L.latLngBounds(points.map(p=>[p.lat,p.lng])).pad(.15));
    }
}

async function attachTracking(orderId) {
    trackingAbort?.abort();currentOrderId=orderId;$("refreshOrder").classList.remove("hidden");
    if(!currentOrderMeta){try{currentOrderMeta=await T.request(`/api/orders/${encodeURIComponent(orderId)}`,{token})}catch(error){console.warn("Order details unavailable:",error.message)}}
    await loadTracking(orderId);
    trackingAbort=new AbortController();
    T.streamOrder(orderId,token,async(name)=>{if(["snapshot","assignment.created","rider.location","order.status"].includes(name)){await loadTracking(orderId);if(name==="order.status")toast("Order status updated.")}},trackingAbort.signal).catch(error=>{if(!trackingAbort.signal.aborted)T.setMessage($("checkoutMessage"),error.message,true)});
}

$("refreshOrder").addEventListener("click",()=>currentOrderId&&loadTracking(currentOrderId).catch(error=>toast(error.message)));
$("returnToShop").addEventListener("click",()=>{
    showingOrderExperience=false;
    $("orderExperience").classList.add("hidden");$("shopScreen").classList.remove("hidden");$("customerMapCard").classList.add("hidden");
    $("orderShortcut").classList.toggle("hidden",!currentOrderId);
    $("welcomeTitle").textContent="Find your next favourite";$("welcomeSubtitle").textContent="Choose a verified restaurant and explore its menu.";
    updateDeliveryAvailability();renderCart();
});
$("viewCurrentOrder").addEventListener("click",()=>{
    if(!currentOrderId)return;
    showingOrderExperience=true;
    loadTracking(currentOrderId).catch(error=>toast(error.message));
});
$("refreshRestaurants").addEventListener("click",loadRestaurants);
window.tomatoSupportContext=()=>currentOrderId?{order_id:currentOrderId}:{};
validateSession();
